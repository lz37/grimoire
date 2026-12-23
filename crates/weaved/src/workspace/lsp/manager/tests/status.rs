//! Server status: advertised capabilities and the lifecycle and progress
//! windows a status read reports.

use std::time::Instant;

use sigil_protocol::rpc::lsp::{LspCapabilitiesResult, LspProgressKind, LspStatusResult};

use super::*;

const CAPABILITIES: &str = sigil_protocol::rpc::methods::METHOD_LSP_CAPABILITIES;
const STATUS: &str = sigil_protocol::rpc::methods::METHOD_LSP_STATUS;

#[tokio::test]
async fn capabilities_report_what_the_server_advertised() {
  let (_root, services, registry, peer) = served("lsp-flat-capabilities");
  let advertised = json!({
      "hoverProvider": true,
      "documentFormattingProvider": true,
      "documentSymbolProvider": { "label": "symbols" },
  });
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize_with(advertised);
    peer.expect("initialized");
    peer
  });
  let task = navigation_task("c1", CAPABILITIES, json!({ "workspace": "proj" }), 5_000);
  let terminal = answered(super::capabilities(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = terminal else {
    panic!("capabilities are an answer, not a failure");
  };
  let answer: LspCapabilitiesResult = serde_json::from_value(value).expect("capabilities shape");
  assert_eq!(answer.workspace, "proj");
  assert_eq!(answer.servers.len(), 1);
  assert_eq!(answer.servers[0].server, SERVER);
  assert!(answer.servers[0].initialized);
  assert_eq!(
    answer.servers[0].capabilities,
    json!({
        "hoverProvider": true,
        "documentFormattingProvider": true,
        "documentSymbolProvider": { "label": "symbols" },
    }),
    "the server's own initialize answer is passed through"
  );
  assert_eq!(
    answer.page.text,
    "1:## rust-analyzer (initialized)\n\
     2:\n\
     3:```json\n\
     4:{\"documentFormattingProvider\":true,\"documentSymbolProvider\":{\"label\":\"symbols\"},\"hoverProvider\":true}\n\
     5:```",
    "the capabilities document is one fenced section per server"
  );
  drop(driven.join().expect("peer"));
  services.stop_workspace("proj");
}

#[tokio::test]
async fn status_reports_the_lifecycle_and_the_open_progress_windows() {
  let (_root, services, registry, peer) = served("lsp-flat-status");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    peer.send(json!({
        "jsonrpc": "2.0",
        "method": "$/progress",
        "params": {
            "token": "index-1",
            "value": { "kind": "begin", "title": "Indexing", "message": "crates", "percentage": 5 },
        },
    }));
    peer.send(json!({
        "jsonrpc": "2.0",
        "method": "$/progress",
        "params": { "token": "scan-1", "value": { "kind": "begin", "title": "Scanning" } },
    }));
    peer.send(json!({
        "jsonrpc": "2.0",
        "method": "$/progress",
        "params": { "token": "scan-1", "value": { "kind": "end" } },
    }));
    peer
  });
  // Progress is a notification the client records as it arrives, so the test
  // polls the status read instead of assuming a write has been processed.
  let started = Instant::now();
  let mut observed = None;
  while started.elapsed() < Duration::from_secs(5) {
    let task = navigation_task("s1", STATUS, json!({ "workspace": "proj" }), 5_000);
    let terminal = answered(super::status(
      task,
      Arc::clone(&registry),
      Arc::clone(&services),
    ))
    .await;
    let Terminal::Ok(value) = terminal else {
      panic!("a status read is an answer");
    };
    let answer: LspStatusResult = serde_json::from_value(value).expect("status shape");
    if !answer.servers[0].indexing.is_empty() {
      observed = Some(answer);
      break;
    }
    tokio::time::sleep(Duration::from_millis(10)).await;
  }
  let answer = observed.expect("the progress window was recorded");
  assert_eq!(answer.servers.len(), 1);
  assert_eq!(answer.servers[0].server, SERVER);
  assert_eq!(answer.servers[0].status, WorkspaceStatus::Running);
  assert!(answer.servers[0].initialized);
  // The `end` closed its own window: only the one still running is reported.
  assert_eq!(answer.servers[0].indexing.len(), 1);
  let window = &answer.servers[0].indexing[0];
  assert_eq!(window.token, json!("index-1"));
  assert_eq!(window.kind, LspProgressKind::Begin);
  assert_eq!(window.title.as_deref(), Some("Indexing"));
  assert_eq!(window.message.as_deref(), Some("crates"));
  assert_eq!(window.percentage, Some(5));
  assert_eq!(
    answer.page.text,
    "1:| Server | Status | Initialized | Indexing |\n\
     2:| --- | --- | --- | --- |\n\
     3:| rust-analyzer | running | initialized | begin Indexing: crates 5% |",
    "the status document is the same facts as one table"
  );
  drop(driven.join().expect("peer"));
  services.stop_workspace("proj");
}
