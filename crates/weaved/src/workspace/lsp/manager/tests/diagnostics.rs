//! Diagnostic snapshots: every server's section of one document and the
//! facts a pinned version reports from the snapshot the server answered.

use sigil_protocol::rpc::lsp::LspDiagnosticsResult;

use super::*;

#[tokio::test]
async fn diagnostics_render_every_server_section_of_one_document() {
  let (root, services, registry, peer) = served("lsp-selector-diagnostics");
  let text = "fn main() {}\n";
  let (canonical, _document) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let published = json!([
      {
          "range": {
              "start": { "line": 0, "character": 4 },
              "end": { "line": 0, "character": 8 },
          },
          "severity": 2,
          "source": "rust-analyzer",
          "code": "unused",
          "message": "unused variable",
      },
      {
          "range": {
              "start": { "line": 0, "character": 0 },
              "end": { "line": 0, "character": 2 },
          },
          "severity": 1,
          "message": "mismatched types",
      },
  ]);
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let version = expect_open(&mut peer, "fn main() {}\n");
    peer.publish(&uri, Some(version), published);
    (peer, version)
  });
  let params = json!({
      "workspace": "proj",
      "path": "src/main.rs",
      "wait_ms": 5_000,
      "program_bytes": 4_096,
  });
  let answer = answered(super::diagnostics(
    diagnostics_task("d1", params, 5_000, StopSignal::new()),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (peer, version) = driven.join().expect("peer");
  let Terminal::Ok(value) = answer else {
    panic!("a publish is a success");
  };
  let answer: LspDiagnosticsResult = serde_json::from_value(value).expect("diagnostics shape");
  assert_eq!(answer.version, version, "the version the sections describe");
  // The answer names the document the way this workspace call takes it back.
  assert_eq!(
    answer.path,
    format!("src{}main.rs", std::path::MAIN_SEPARATOR)
  );
  assert_eq!(
    answer.page.text,
    "1:## rust-analyzer (2 diagnostics)\n\
     2:\n\
     3:| Line | Column | Severity | Source | Code | Message |\n\
     4:| --- | --- | --- | --- | --- | --- |\n\
     5:| 1 | 5 | warning | rust-analyzer | unused | unused variable |\n\
     6:| 1 | 1 | error |  |  | mismatched types |"
  );
  assert_eq!(answer.page.total_lines, 6);
  assert!(!answer.page.truncated);
  // An unpinned read is the page alone: nothing on the wire is a second copy.
  assert!(answer.servers.is_none());
  let program = answer.program.as_ref().expect("program requested");
  assert_eq!(
    program.status,
    sigil_protocol::rpc::shared::ProgramStatus::Complete
  );
  let value = program.value.as_ref().expect("complete program value");
  assert_eq!(value["version"], json!(version));
  assert_eq!(value["servers"][0]["server"], json!("rust-analyzer"));
  assert_eq!(
    value["servers"][0]["diagnostics"].as_array().map(Vec::len),
    Some(2)
  );
  assert!(value["servers"][0].get("error").is_none());

  // A version-pinned read is a mutation's own question — "what did the servers
  // that took these bytes publish" — so the same answers also travel as facts,
  // from the same answer and with no item page of their own.
  let exact = answered(super::diagnostics(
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
  let Terminal::Ok(value) = exact else {
    panic!("a pinned version is answered");
  };
  let exact: LspDiagnosticsResult = serde_json::from_value(value).expect("diagnostics shape");
  assert_eq!(exact.version, version);
  assert_eq!(exact.path, crate::fs::path::display(&canonical));
  let facts = exact.servers.expect("a pinned version carries its facts");
  assert_eq!(facts.len(), 1);
  assert_eq!(facts[0].server, "rust-analyzer");
  assert_eq!(facts[0].diagnostics.len(), 2);
  assert!(facts[0].error.is_none());
  assert_eq!(exact.page, answer.page, "the page is still the answer");

  // An over-budget program request keeps the page but omits the value.
  let limited = answered(super::diagnostics(
    diagnostics_task(
      "d3",
      json!({
          "workspace": "proj",
          "path": "src/main.rs",
          "version": version,
          "wait_ms": 5_000,
          "program_bytes": 8,
      }),
      5_000,
      StopSignal::new(),
    ),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = limited else {
    panic!("an over-budget program request is still a successful answer");
  };
  let limited: LspDiagnosticsResult = serde_json::from_value(value).expect("diagnostics shape");
  let program = limited.program.as_ref().expect("program requested");
  assert_eq!(
    program.status,
    sigil_protocol::rpc::shared::ProgramStatus::Limit
  );
  assert!(program.value.is_none());
  assert_eq!(program.reason.as_deref(), Some("program_bytes"));
  assert_eq!(limited.page, answer.page);
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_failed_server_keeps_its_section_and_raw_drops_the_numbers() {
  let (root, services, registry, peer) = served("lsp-selector-raw");
  document(&root, "fn main() {}\n");
  // No server is needed to render the entry a failed one left behind: the
  // document states what the server had to say instead of dropping the section.
  drop(peer);
  let task = diagnostics_task(
    "d1",
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "selector": ["raw"],
        "wait_ms": 1,
        "program_bytes": 4_096,
    }),
    5_000,
    StopSignal::new(),
  );
  let terminal = answered(super::diagnostics(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = terminal else {
    panic!("a failed server is an answer, not a call failure");
  };
  let answer: LspDiagnosticsResult = serde_json::from_value(value).expect("diagnostics shape");
  assert!(
    answer.page.text.starts_with("## rust-analyzer"),
    "{}",
    answer.page.text
  );
  assert!(
    answer.page.text.contains("error `"),
    "the section states the server's own failure: {}",
    answer.page.text
  );
  assert!(
    !answer.page.text.starts_with("1:"),
    "raw drops the line numbers: {}",
    answer.page.text
  );
  let program = answer.program.as_ref().expect("program requested");
  assert_eq!(
    program.status,
    sigil_protocol::rpc::shared::ProgramStatus::Partial
  );
  assert_eq!(program.reason.as_deref(), Some("server_error"));
  let value = program.value.as_ref().expect("partial value keeps rows");
  assert_eq!(value["servers"][0]["server"], json!("rust-analyzer"));
  assert_eq!(value["servers"][0]["diagnostics"], json!([]));
  assert!(value["servers"][0].get("error").is_some());
  services.stop_workspace("proj");
}

#[tokio::test]
async fn unpinned_diagnostics_convert_against_the_sent_snapshot_after_a_rewrite() {
  let (root, services, registry, peer) = served("lsp-selector-diagnostics-rewrite");
  let text = "😀😀x\n";
  let (canonical, _document) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let rewritten = canonical.clone();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let version = expect_open(&mut peer, "😀😀x\n");
    // An editor replaces the file after its version was sent but before the
    // server publishes. The answer describes the sent bytes, not this rewrite.
    std::fs::write(&rewritten, "abcdx\n").expect("rewrite the document");
    peer.publish(
      &uri,
      Some(version),
      json!([{
          "range": {
              "start": { "line": 0, "character": 4 },
              "end": { "line": 0, "character": 5 },
          },
          "severity": 1,
          "source": "rust-analyzer",
          "code": "E0308",
          "message": "bad x",
      }]),
    );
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
  assert!(
    answer
      .page
      .text
      .contains("| 1 | 3 | error | rust-analyzer | E0308 | bad x |"),
    "the page converts against the sent snapshot, not the rewritten file: {}",
    answer.page.text
  );
  let facts = answer.servers.expect("facts requested");
  assert_eq!(facts[0].diagnostics[0]["line"], json!(1));
  assert_eq!(facts[0].diagnostics[0]["column"], json!(3));
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn program_rows_are_not_limited_by_the_selected_page() {
  let (root, services, registry, peer) = served("lsp-program-diagnostics");
  let text = "fn main() {}\n";
  let (canonical, _document) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let version = expect_open(&mut peer, "fn main() {}\n");
    peer.publish(
      &uri,
      Some(version),
      json!([
          {
              "range": {
                  "start": { "line": 0, "character": 4 },
                  "end": { "line": 0, "character": 8 },
              },
              "severity": 2,
              "message": "unused variable",
          },
          {
              "range": {
                  "start": { "line": 0, "character": 0 },
                  "end": { "line": 0, "character": 2 },
              },
              "severity": 1,
              "message": "mismatched types",
          },
      ]),
    );
    (peer, version)
  });
  let answer = answered(super::diagnostics(
    diagnostics_task(
      "d1",
      json!({
          "workspace": "proj",
          "path": "src/main.rs",
          "selector": ["folded:1-1"],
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
  let Terminal::Ok(value) = answer else {
    panic!("a publish is a success");
  };
  let answer: LspDiagnosticsResult = serde_json::from_value(value).expect("diagnostics shape");
  assert_eq!(answer.page.first_line, 1);
  assert_eq!(answer.page.last_line, 1, "the page selected one line");
  let program = answer.program.as_ref().expect("program requested");
  let value = program.value.as_ref().expect("complete program value");
  assert_eq!(value["version"], json!(version));
  assert_eq!(
    value["servers"][0]["diagnostics"].as_array().map(Vec::len),
    Some(2),
    "program data keeps every row before the page selection"
  );
  assert!(
    answer.servers.is_none(),
    "asking for program data does not leak selected facts"
  );
  drop(peer);
  services.stop_workspace("proj");
}
