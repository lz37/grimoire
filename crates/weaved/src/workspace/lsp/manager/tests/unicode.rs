//! Unicode diagnostic positions: UTF-16 offsets from the server converted to
//! 1-based character columns on the sent snapshot, batched over long and sparse
//! lines.

use sigil_protocol::rpc::lsp::LspDiagnosticsResult;

use super::*;

#[tokio::test]
async fn unpinned_diagnostics_convert_characters_and_project_bounded_facts() {
  let (root, services, registry, peer) = served("lsp-selector-diagnostics-chars");
  let text = "😀😀x\n";
  let (canonical, _document) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  // `x` starts at UTF-16 offset 4 after two emoji, but at character column 3.
  let published = json!([{
      "range": {
          "start": { "line": 0, "character": 4 },
          "end": { "line": 0, "character": 5 },
      },
      "severity": 1,
      "source": "rust-analyzer",
      "code": "E0308",
      "message": "bad x",
      "data": { "opaque": "never on the public facts" },
      "relatedInformation": [{
          "location": { "uri": uri, "range": { "start": { "line": 0, "character": 0 }, "end": { "line": 0, "character": 1 } } },
          "message": "related",
      }],
  }]);
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let version = expect_open(&mut peer, "😀😀x\n");
    peer.publish(&uri, Some(version), published);
    (peer, version)
  });
  let unpinned = answered(super::diagnostics(
    diagnostics_task(
      "d1",
      json!({
          "workspace": "proj",
          "path": "src/main.rs",
          "selector": ["raw"],
          "facts": true,
          "wait_ms": 5_000,
          "program_bytes": 4_096,
      }),
      5_000,
      StopSignal::new(),
    ),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (peer, version) = driven.join().expect("peer");
  let Terminal::Ok(value) = unpinned else {
    panic!("a publish is a success");
  };
  let answer: LspDiagnosticsResult = serde_json::from_value(value).expect("diagnostics shape");
  assert!(
    answer
      .page
      .text
      .contains("| 1 | 3 | error | rust-analyzer | E0308 | bad x |"),
    "the page converts to a 1-based character column: {}",
    answer.page.text
  );
  let facts = answer.servers.expect("facts requested");
  let diagnostic = &facts[0].diagnostics[0];
  assert_eq!(diagnostic["line"], json!(1));
  assert_eq!(diagnostic["column"], json!(3));
  assert_eq!(diagnostic["message"], json!("bad x"));
  assert!(diagnostic.get("data").is_none());
  assert!(diagnostic.get("relatedInformation").is_none());
  assert!(diagnostic.get("range").is_none());
  let program = answer
    .program
    .as_ref()
    .expect("program data requested")
    .value
    .as_ref()
    .expect("the raw diagnostics fit the program budget");
  let raw_program = &program["servers"][0]["diagnostics"][0];
  assert_eq!(
    raw_program["range"],
    json!({
        "start": { "line": 0, "character": 4 },
        "end": { "line": 0, "character": 5 },
    }),
    "program data keeps the server's UTF-16 start and end before page projection"
  );
  assert_eq!(
    raw_program["data"],
    json!({ "opaque": "never on the public facts" })
  );
  assert!(raw_program.get("relatedInformation").is_some());

  let pinned = answered(super::diagnostics(
    diagnostics_task(
      "d2",
      json!({
          "workspace": "proj",
          "path": "src/main.rs",
          "version": version,
          "wait_ms": 5_000,
      }),
      5_000,
      StopSignal::new(),
    ),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  drop(peer);
  let Terminal::Ok(value) = pinned else {
    panic!("a pinned answer is a success");
  };
  let pinned: LspDiagnosticsResult = serde_json::from_value(value).expect("diagnostics shape");
  assert!(
    pinned.page.text.contains("| 1 | 5 | error |"),
    "pinned mutation reads retain the existing raw page offset: {}",
    pinned.page.text
  );
  let raw = pinned.servers.expect("pinned raw facts");
  assert!(raw[0].diagnostics[0].get("data").is_some());
  assert!(raw[0].diagnostics[0].get("relatedInformation").is_some());
  services.stop_workspace("proj");
}

#[tokio::test]
async fn unpinned_diagnostics_batch_duplicate_and_out_of_order_offsets_on_a_long_unicode_line() {
  let (root, services, registry, peer) = served("lsp-selector-diagnostics-long-line");
  let text = format!("{}\n", "😀x".repeat(20_000));
  let (canonical, _document) = document(&root, &text);
  let uri = file_uri(&canonical).expect("file uri");
  let diagnostic = |character: u32, message: &str| {
    json!({
        "range": {
            "start": { "line": 0, "character": character },
            "end": { "line": 0, "character": character },
        },
        "severity": 1,
        "source": "rust-analyzer",
        "code": "E0308",
        "message": message,
    })
  };
  let published = serde_json::Value::Array(vec![
    diagnostic(3 * 18_000 + 1, "first-high"),
    diagnostic(3 * 100 + 2, "mid"),
    diagnostic(3 * 100, "mid-boundary"),
    diagnostic(3 * 100 + 2, "mid-duplicate"),
    diagnostic(3 * 18_000 + 1, "first-duplicate"),
    diagnostic(3 * 20_000 + 5, "past-end"),
    diagnostic(0, "zero"),
  ]);
  let expected = [
    ("first-high", 36_002u32),
    ("mid", 202),
    ("mid-boundary", 201),
    ("mid-duplicate", 202),
    ("first-duplicate", 36_002),
    ("past-end", 40_001),
    ("zero", 1),
  ];
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let version = expect_open(&mut peer, &text);
    peer.publish(&uri, Some(version), published);
    (peer, version)
  });
  let answer = answered(super::diagnostics(
    diagnostics_task(
      "d1",
      json!({
          "workspace": "proj",
          "path": "src/main.rs",
          "selector": ["raw"],
          "facts": true,
          "wait_ms": 5_000,
      }),
      5_000,
      StopSignal::new(),
    ),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (peer, version) = driven.join().expect("peer");
  let Terminal::Ok(value) = answer else {
    panic!("a publish is a success");
  };
  let answer: LspDiagnosticsResult = serde_json::from_value(value).expect("diagnostics shape");
  assert_eq!(answer.version, version);
  for &(message, column) in &expected {
    let row = format!("| 1 | {column} | error | rust-analyzer | E0308 | {message} |");
    assert!(
      answer.page.text.contains(&row),
      "expected row {row:?} in {}",
      answer.page.text
    );
  }
  let facts = answer.servers.expect("facts requested");
  assert_eq!(facts[0].diagnostics.len(), expected.len());
  for (diagnostic, &(message, column)) in facts[0].diagnostics.iter().zip(expected.iter()) {
    assert_eq!(diagnostic["line"], json!(1));
    assert_eq!(diagnostic["column"], json!(column));
    assert_eq!(diagnostic["message"], json!(message));
  }
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn unpinned_diagnostics_batch_offsets_across_a_sparse_many_newline_snapshot() {
  let (root, services, registry, peer) = served("lsp-selector-diagnostics-sparse");
  let text = format!(
    "x😀{}{}{}",
    "\n".repeat(17_000),
    "漢😀z",
    "\n".repeat(3_000)
  );
  let (canonical, _document) = document(&root, &text);
  let uri = file_uri(&canonical).expect("file uri");
  let diagnostic = |line: u32, character: u32, message: &str| {
    json!({
        "range": {
            "start": { "line": line, "character": character },
            "end": { "line": line, "character": character },
        },
        "severity": 1,
        "source": "rust-analyzer",
        "code": "E0308",
        "message": message,
    })
  };
  let published = serde_json::Value::Array(vec![
    diagnostic(17_000, 2, "deep-inside-emoji"),
    diagnostic(0, 2, "top-inside-emoji"),
    diagnostic(17_000, 4, "deep-past-end"),
    diagnostic(17_000, 2, "deep-duplicate"),
    diagnostic(0, 1, "top-start-emoji"),
    diagnostic(17_000, 0, "deep-zero"),
    diagnostic(5_000, 3, "empty-line"),
    diagnostic(20_500, 4, "out-of-range"),
    diagnostic(17_000, 4, "deep-past-end-duplicate"),
    diagnostic(0, 2, "top-inside-emoji-duplicate"),
  ]);
  let expected = [
    ("deep-inside-emoji", 17_001u32, 3u32),
    ("top-inside-emoji", 1, 3),
    ("deep-past-end", 17_001, 4),
    ("deep-duplicate", 17_001, 3),
    ("top-start-emoji", 1, 2),
    ("deep-zero", 17_001, 1),
    ("empty-line", 5_001, 1),
    ("out-of-range", 20_501, 5),
    ("deep-past-end-duplicate", 17_001, 4),
    ("top-inside-emoji-duplicate", 1, 3),
  ];
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let version = expect_open(&mut peer, &text);
    peer.publish(&uri, Some(version), published);
    (peer, version)
  });
  let answer = answered(super::diagnostics(
    diagnostics_task(
      "d1",
      json!({
          "workspace": "proj",
          "path": "src/main.rs",
          "selector": ["raw"],
          "facts": true,
          "wait_ms": 5_000,
      }),
      5_000,
      StopSignal::new(),
    ),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (peer, version) = driven.join().expect("peer");
  let Terminal::Ok(value) = answer else {
    panic!("a publish is a success");
  };
  let answer: LspDiagnosticsResult = serde_json::from_value(value).expect("diagnostics shape");
  assert_eq!(answer.version, version);
  for &(message, line, column) in &expected {
    let row = format!("| {line} | {column} | error | rust-analyzer | E0308 | {message} |");
    assert!(
      answer.page.text.contains(&row),
      "expected row {row:?} in {}",
      answer.page.text
    );
  }
  let facts = answer.servers.expect("facts requested");
  assert_eq!(facts[0].diagnostics.len(), expected.len());
  for (diagnostic, &(message, line, column)) in facts[0].diagnostics.iter().zip(expected.iter()) {
    assert_eq!(diagnostic["line"], json!(line));
    assert_eq!(diagnostic["column"], json!(column));
    assert_eq!(diagnostic["message"], json!(message));
  }
  drop(peer);
  services.stop_workspace("proj");
}
