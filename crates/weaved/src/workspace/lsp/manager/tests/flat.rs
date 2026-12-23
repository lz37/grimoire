//! The flat LSP surface: the raw request, symbols, code actions, renames and the
//! lifecycle reads, driven end to end through the streaming entries.
//!
//! Every test speaks to a controlled peer and asserts what a consumer sees: the
//! frames the server received, the bytes on disk, the document versions queued and
//! the result or error object. Nothing here asserts a private helper.
//!
//! The workspace-edit tests at the end pin the rules a server must not be able to
//! break: an edit is confined to the workspace against the disk its own earlier
//! steps produced, an answer about replaced bytes is refused, ordered steps are
//! applied in sequence, and no earlier step is left behind a failure.

use std::future::Future;

use serde_json::json;
use sigil_protocol::error::REASON_ALREADY_EXISTS;
use sigil_protocol::rpc::lsp::{
  LspCapabilitiesResult, LspCodeActionsResult, LspProgressKind, LspRenameFileResult,
  LspRenameResult, LspRequestResult, LspStatusResult, LspSymbolsResult, LspTextEdit,
};

use super::*;
use crate::workspace::REASON_ESCAPES_WORKSPACE;

/// The methods this file drives, as the dispatcher names them.
const REQUEST: &str = sigil_protocol::rpc::methods::METHOD_LSP_REQUEST;
const SYMBOLS: &str = sigil_protocol::rpc::methods::METHOD_LSP_SYMBOLS;
const STATUS: &str = sigil_protocol::rpc::methods::METHOD_LSP_STATUS;
const CAPABILITIES: &str = sigil_protocol::rpc::methods::METHOD_LSP_CAPABILITIES;
const CODE_ACTIONS: &str = sigil_protocol::rpc::methods::METHOD_LSP_CODE_ACTIONS;
const RENAME: &str = sigil_protocol::rpc::methods::METHOD_LSP_RENAME;
const RENAME_FILE: &str = sigil_protocol::rpc::methods::METHOD_LSP_RENAME_FILE;
const IMPLEMENTATION: &str = sigil_protocol::rpc::methods::METHOD_LSP_IMPLEMENTATION;
const TYPE_DEFINITION: &str = sigil_protocol::rpc::methods::METHOD_LSP_TYPE_DEFINITION;
const DEFINITION: &str = sigil_protocol::rpc::methods::METHOD_LSP_DEFINITION;

/// One call, under a ceiling far above the budget it was given.
async fn answered(future: impl Future<Output = Terminal>) -> Terminal {
  tokio::time::timeout(Duration::from_secs(10), future)
    .await
    .expect("the call answers")
}

/// A registered workspace whose two configured servers both handle `.rs`, each a
/// controlled peer, so a call that must ask every server can be driven end to end.
///
/// The peers are returned by configured name: the workspace's own order is the
/// configuration's, which is keyed by name.
fn served_pair(label: &str) -> (PathBuf, Arc<LspRuntime>, Arc<Registry>, Peer, Peer) {
  let (root, _file) = project(label);
  let other = second();
  std::fs::write(
    root.join(".lsp.json"),
    json!({ "servers": {
        SERVER: {
            "command": "/nonexistent/rust-analyzer",
            "fileTypes": [".rs"],
        },
        OTHER: {
            "command": "/nonexistent/eslint",
            "fileTypes": [".rs"],
        },
    } })
    .to_string(),
  )
  .expect("write the workspace configuration");
  let registry = Registry::new();
  registry
    .open(&sigil_protocol::rpc::workspace::WorkspaceOpenParams {
      path: path::display(&root),
      name: Some("proj".to_string()),
      direnv: None,
      timeout_ms: None,
    })
    .expect("open the workspace");
  let services = Arc::new(LspRuntime::new());
  let (hands, peer) = Peer::pair();
  services
    .workspace("proj", &root, &environment())
    .attach(&config(), hands.reader, hands.writer)
    .expect("attach the peer");
  let (other_hands, other_peer) = Peer::pair();
  services
    .workspace("proj", &root, &environment())
    .attach(&other, other_hands.reader, other_hands.writer)
    .expect("attach the second peer");
  (root, services, Arc::new(registry), peer, other_peer)
}

#[tokio::test]
async fn a_raw_request_carries_the_callers_method_and_payload() {
  let (_root, services, registry, peer) = served("lsp-flat-raw");
  let (seen, request) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let request = peer.answer_request("custom/ping", json!({ "pong": true }));
    seen.send(request).expect("the test is listening");
    peer
  });
  let task = navigation_task(
    "q1",
    REQUEST,
    json!({
        "workspace": "proj",
        "method": "custom/ping",
        "payload": { "question": [1, 2] },
    }),
    5_000,
  );
  let store = streams("lsp-raw-short");
  let terminal = answered(super::request(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
    Arc::clone(&store),
  ))
  .await;
  let sent = request
    .recv_timeout(Duration::from_secs(5))
    .expect("the server saw the request");
  assert_eq!(sent["params"], json!({ "question": [1, 2] }));
  let Terminal::Ok(value) = terminal else {
    panic!("a server that answered is a successful call");
  };
  let answer: LspRequestResult = serde_json::from_value(value).expect("request shape");
  assert_eq!(answer.workspace, "proj");
  assert_eq!(answer.server, SERVER);
  assert_eq!(answer.method, "custom/ping");
  assert_eq!(answer.result, json!({ "pong": true }));
  assert_eq!(
    answer.page.text, "1:```json\n2:{\n3:  \"pong\": true\n4:}\n5:```",
    "a structured reply is one deterministic fenced JSON document"
  );
  assert_eq!(
    answer.result_id, None,
    "a short reply is answered whole and stores nothing"
  );
  assert!(
    store.scan().expect("list the results").is_empty(),
    "nothing was sealed, so the store holds nothing"
  );
  drop(driven.join().expect("peer"));
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_raw_request_propagates_the_servers_error() {
  let (_root, services, registry, peer) = served("lsp-flat-raw-error");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let request = peer.expect("custom/missing");
    let id = request["id"].clone();
    peer.send(json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": -32601, "message": "no custom/missing" },
    }));
    peer
  });
  let task = navigation_task(
    "q1",
    REQUEST,
    json!({ "workspace": "proj", "method": "custom/missing", "payload": {} }),
    5_000,
  );
  let store = streams("lsp-raw-error");
  let terminal = answered(super::request(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
    Arc::clone(&store),
  ))
  .await;
  let Terminal::Err(error) = terminal else {
    panic!("a refused method is not a success");
  };
  assert_eq!(error.code, ErrorCode::UpstreamError);
  assert_eq!(error.reason(), Some("lsp_request_failed"));
  let data = error.data.expect("structured data");
  assert_eq!(data["server"], SERVER);
  assert_eq!(data["method"], "custom/missing");
  assert_eq!(data["code"], -32601);
  assert!(
    store.scan().expect("list the results").is_empty(),
    "a refused method seals nothing"
  );
  drop(driven.join().expect("peer"));
  services.stop_workspace("proj");
}

#[tokio::test]
async fn an_auto_built_request_fills_the_document_and_the_position() {
  let (root, services, registry, peer) = served("lsp-flat-built");
  let text = "fn main() {}\n";
  let (canonical, _display) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let (seen, request) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    let request = peer.answer_request(
      "textDocument/hover",
      json!({ "contents": { "kind": "markdown", "value": "fn main() -> ()" } }),
    );
    seen.send(request).expect("the test is listening");
    peer
  });
  // The caller names the symbol, not a column: the node reads the line it named
  // and sends the UTF-16 position the server counts in.
  let task = navigation_task(
    "q1",
    REQUEST,
    json!({
        "workspace": "proj",
        "method": "textDocument/hover",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
    }),
    5_000,
  );
  let terminal = answered(super::request(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
    streams("lsp-request"),
  ))
  .await;
  let sent = request
    .recv_timeout(Duration::from_secs(5))
    .expect("the server saw the request");
  assert_eq!(
    sent["params"],
    json!({ "textDocument": { "uri": uri }, "position": { "line": 0, "character": 3 } })
  );
  let Terminal::Ok(value) = terminal else {
    panic!("a server that answered is a successful call");
  };
  let answer: LspRequestResult = serde_json::from_value(value).expect("request shape");
  assert_eq!(
    answer.result,
    json!({ "contents": { "kind": "markdown", "value": "fn main() -> ()" } }),
    "the server's own result is passed through unchanged"
  );
  drop(driven.join().expect("peer"));
  services.stop_workspace("proj");
}

#[tokio::test]
async fn an_auto_built_workspace_symbol_request_carries_only_the_query() {
  let (_root, services, registry, peer) = served("lsp-flat-built-symbols");
  let (seen, request) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let request = peer.answer_request("workspace/symbol", json!([]));
    seen.send(request).expect("the test is listening");
    peer
  });
  let task = navigation_task(
    "q1",
    REQUEST,
    json!({ "workspace": "proj", "method": "workspace/symbol", "query": "main" }),
    5_000,
  );
  let terminal = answered(super::request(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
    streams("lsp-request"),
  ))
  .await;
  let sent = request
    .recv_timeout(Duration::from_secs(5))
    .expect("the server saw the request");
  // A workspace search addresses no document, so no `textDocument` is invented.
  assert_eq!(sent["params"], json!({ "query": "main" }));
  let Terminal::Ok(value) = terminal else {
    panic!("an empty workspace search is a successful call");
  };
  let answer: LspRequestResult = serde_json::from_value(value).expect("request shape");
  assert_eq!(answer.result, json!([]));
  drop(driven.join().expect("peer"));
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_request_that_needs_a_position_without_one_is_refused() {
  let (root, services, registry, peer) = served("lsp-flat-no-position");
  document(&root, "fn main() {}\n");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    peer
  });
  let task = navigation_task(
    "q1",
    REQUEST,
    json!({ "workspace": "proj", "method": "textDocument/hover", "path": "src/main.rs" }),
    5_000,
  );
  let terminal = answered(super::request(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
    streams("lsp-request"),
  ))
  .await;
  let Terminal::Err(error) = terminal else {
    panic!("a method this node cannot place is not sent");
  };
  assert_eq!(error.code, ErrorCode::BadFrame);
  assert_eq!(error.reason(), Some("lsp_request_no_position"));
  let data = error.data.expect("structured data");
  assert_eq!(data["field"], "line");
  assert_eq!(data["method"], "textDocument/hover");
  drop(driven.join().expect("peer"));
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_request_for_a_name_that_is_not_a_method_is_refused() {
  let (_root, services, registry, peer) = served("lsp-flat-not-a-method");
  drop(peer);
  let task = navigation_task(
    "q1",
    REQUEST,
    json!({ "workspace": "proj", "method": "hover" }),
    5_000,
  );
  let terminal = answered(super::request(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
    streams("lsp-request"),
  ))
  .await;
  let Terminal::Err(error) = terminal else {
    panic!("a name with no method behind it is refused");
  };
  assert_eq!(error.code, ErrorCode::BadFrame);
  assert_eq!(error.reason(), Some("lsp_request_invalid"));
  assert_eq!(error.data.expect("data")["method"], "hover");
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_long_reply_is_sealed_once_and_later_pages_read_the_copy() {
  let (root, services, registry, peer) = served("lsp-flat-raw-sealed");
  // 3000 short lines: past the inline budget and past the default folded window.
  let body: String = (0..3000)
    .map(|index| format!("line {index:04} ..............................\n"))
    .collect();
  let reply = body.clone();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    peer.answer_request("custom/long", json!(reply));
    peer
  });
  let store = streams("lsp-raw-sealed");
  let task = navigation_task(
    "q1",
    REQUEST,
    json!({ "workspace": "proj", "method": "custom/long" }),
    5_000,
  );
  let terminal = answered(super::request(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
    Arc::clone(&store),
  ))
  .await;
  let Terminal::Ok(value) = terminal else {
    panic!("a long reply is still a successful call");
  };
  let answer: LspRequestResult = serde_json::from_value(value).expect("request shape");
  assert_eq!(
    answer.result,
    json!(body),
    "the value keeps the structured reply"
  );
  let id = answer.result_id.clone().expect("a long reply is sealed");
  assert_eq!(answer.page.first_line, 1);
  assert_eq!(answer.page.total_lines, 3000);
  assert_eq!(answer.page.last_line, 2000);
  assert!(answer.page.truncated);
  let next = answer.page.next_selector.clone().expect("a continuation");
  assert_eq!(next, vec!["folded:2001-3000".to_string()]);
  // The method is over before any page is read: only the sealed copy can answer.
  drop(driven.join().expect("peer"));
  services.stop_workspace("proj");
  let node = crate::stream::ResultOwner::default().key();
  assert!(store.resolve(Some(&node), &id).is_err());
  let owner = crate::stream::ResultOwner::workspace(None, "proj", &root).key();
  let key = store.resolve(Some(&owner), &id).expect("the sealed reply");
  let head = store.page(&key, &[]).expect("the stored head");
  assert_eq!(
    head.text, answer.page.text,
    "the preview and the stored head are one document"
  );
  let tail = store.page(&key, &next).expect("the stored tail");
  assert!(
    tail.text.starts_with("2001:line 2000 "),
    "the tail continues at the folded line the preview named: {}",
    &tail.text[..40]
  );
  assert_eq!(tail.total_lines, 3000);
  assert!(!tail.truncated);
  assert_eq!(
    tail.next_selector, None,
    "the stored reply ends where it ends"
  );
}

#[test]
fn a_spilled_reply_previews_the_stored_bare_cr_at_eof() {
  let store = streams("lsp-raw-cr-at-eof");
  let body = format!("{}\r", "x".repeat(52_800));
  let (preview, pending) =
    super::super::page::sealed(&store, Default::default(), &body).expect("captured reply");
  let id = pending.id().expect("sealed");
  let key = store
    .resolve(Some(&crate::stream::ResultOwner::default().key()), &id)
    .expect("result key");
  let saved = store.page(&key, &[]).expect("stored page");
  assert!(saved.text.ends_with('\r'));
  assert_eq!(preview.text, saved.text);
  assert_eq!(preview.total_lines, saved.total_lines);
  drop(pending);
  assert!(
    store
      .resolve(Some(&crate::stream::ResultOwner::default().key()), &id)
      .is_err(),
    "unpublished results are discarded"
  );
}

#[test]
fn an_inline_reply_preserves_the_bare_carriage_return_at_eof() {
  let store = streams("lsp-raw-inline-cr");
  let (preview, pending) =
    super::super::page::sealed(&store, Default::default(), "x\r\r\ny\r").expect("inline reply");
  assert_eq!(preview.text, "1:x\r\n2:y\r");
  assert_eq!(pending.id(), None);
}

#[test]
fn the_retention_limit_counts_content_not_raw_or_jsonl_bytes() {
  let store = crate::stream::open_store(
    crate::test_support::temp_dir("lsp-raw-retention"),
    result_core::Limits {
      retain: 4096,
      compact_at: 8192,
      ..result_core::Limits::default()
    },
  )
  .expect("open a small store");
  let (page, pending) = super::super::page::sealed(&store, Default::default(), &"x\n".repeat(2049))
    .expect("content fits despite raw and encoded byte sizes");
  let id = pending.id().expect("sealed");
  pending.publish();
  assert_eq!(page.next_selector, Some(vec!["folded:2001-2049".into()]));
  let key = store
    .resolve(Some(&crate::stream::ResultOwner::default().key()), &id)
    .expect("published result");
  let tail = store
    .page(&key, &page.next_selector.unwrap())
    .expect("tail");
  assert!(tail.text.ends_with("2049:x"));
  assert!(!tail.truncated);

  let Err(error) = super::super::page::sealed(&store, Default::default(), &"x\n".repeat(4097))
  else {
    panic!("an over-limit reply must not seal a partial result");
  };
  assert_eq!(error.reason(), Some("result_too_large"));
  assert_eq!(store.scan().expect("list the results").len(), 1);
}

#[tokio::test]
async fn a_null_reply_is_a_document_not_a_failure() {
  let (_root, services, registry, peer) = served("lsp-flat-raw-null");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    peer.answer_request("custom/optional", json!(null));
    peer
  });
  let task = navigation_task(
    "q1",
    REQUEST,
    json!({
        "workspace": "proj",
        "method": "custom/optional",
        "payload": {},
    }),
    5_000,
  );
  let terminal = answered(super::request(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
    streams("lsp-raw-null"),
  ))
  .await;
  let Terminal::Ok(value) = terminal else {
    panic!("a server that answered null is a successful call");
  };
  let answer: LspRequestResult = serde_json::from_value(value).expect("request shape");
  assert_eq!(
    answer.result,
    json!(null),
    "the null answer is kept as it is"
  );
  assert_eq!(answer.page.text, "1:```json\n2:null\n3:```");
  assert_eq!(answer.result_id, None);
  drop(driven.join().expect("peer"));
  services.stop_workspace("proj");
}

#[tokio::test]
async fn document_and_workspace_symbols_project_their_own_shapes() {
  let (root, services, registry, peer) = served("lsp-flat-symbols");
  let text = "fn main() {\n    let x = 1;\n}\n";
  let (canonical, _document) = document(&root, text);
  // A workspace call answers in the spelling that workspace accepts back, so an
  // in-root symbol names the file without the absolute root prefix.
  let shown = path::model(&canonical, Some(&root));
  let uri = file_uri(&canonical).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {\n    let x = 1;\n}\n");
    // A hierarchical answer: the parent's range covers the body and its child is
    // a range of the same document.
    let document = peer.answer_request(
      "textDocument/documentSymbol",
      json!([{
          "name": "main",
          "kind": 12,
          "range": {
              "start": { "line": 0, "character": 0 },
              "end": { "line": 2, "character": 1 },
          },
          "selectionRange": {
              "start": { "line": 0, "character": 3 },
              "end": { "line": 0, "character": 7 },
          },
          "children": [{
              "name": "x",
              "kind": 13,
              "range": {
                  "start": { "line": 1, "character": 4 },
                  "end": { "line": 1, "character": 13 },
              },
              "selectionRange": {
                  "start": { "line": 1, "character": 8 },
                  "end": { "line": 1, "character": 9 },
              },
          }],
      }]),
    );
    // A workspace answer names a location instead of a range in one document.
    let workspace = peer.answer_request(
      "workspace/symbol",
      json!([{
          "name": "main",
          "kind": 12,
          "containerName": "app",
          "location": {
              "uri": uri,
              "range": {
                  "start": { "line": 0, "character": 3 },
                  "end": { "line": 0, "character": 7 },
              },
          },
      }]),
    );
    (peer, document, workspace)
  });
  let open = navigation_task(
    "s1",
    SYMBOLS,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "selector": ["raw"],
        "facts": true,
    }),
    5_000,
  );
  let opened = answered(super::symbols(
    open,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = opened else {
    panic!("a document symbol answer is a successful call");
  };
  let document: LspSymbolsResult = serde_json::from_value(value).expect("symbols shape");
  assert_eq!(document.path, "src/main.rs");
  assert_eq!(shown, format!("src{}main.rs", std::path::MAIN_SEPARATOR));
  assert_eq!(
    document.page.text,
    format!(
      "## rust-analyzer (2 symbols)\n\
       \n\
       | Name | Kind | Container | Path | Line | Column |\n\
       | --- | --- | --- | --- | --- | --- |\n\
       | main | 12 |  | {shown} | 1 | 4 |\n\
       | x | 13 | main | {shown} | 2 | 9 |"
    )
  );
  assert_eq!(document.page.total_lines, 6);
  let document_facts = document.servers.expect("document symbols facts");
  assert_eq!(document_facts[0].symbols.len(), 2);
  assert!(document_facts[0].symbols[0].container.is_none());
  assert_eq!(
    document_facts[0].symbols[1].container.as_deref(),
    Some("main")
  );

  let workspace = navigation_task(
    "s2",
    SYMBOLS,
    json!({
        "workspace": "proj",
        "path": "*",
        "query": "main",
        "selector": ["raw"],
        "facts": true,
    }),
    5_000,
  );
  let searched = answered(super::symbols(
    workspace,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (peer, document_request, workspace_request) = driven.join().expect("peer");
  assert_eq!(
    document_request["params"],
    json!({ "textDocument": { "uri": file_uri(&canonical).expect("file uri") } })
  );
  assert_eq!(workspace_request["params"], json!({ "query": "main" }));
  let Terminal::Ok(value) = searched else {
    panic!("a workspace search is a successful call");
  };
  let searched: LspSymbolsResult = serde_json::from_value(value).expect("symbols shape");
  assert_eq!(searched.path, "*");
  assert!(
    searched
      .page
      .text
      .contains(&format!("| main | 12 | app | {shown} | 1 | 4 |")),
    "the workspace answer names its container: {}",
    searched.page.text
  );
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn high_fanout_inherited_symbols_serve_heading_and_one_selected_row() {
  let (root, services, registry, peer) = served("lsp-symbol-fanout");
  let text = "fn main() {}\n";
  let (canonical, _document) = document(&root, text);
  let shown = path::model(&canonical, Some(&root));
  let parent = "p".repeat(64 * 1024);
  let children = (0..8_192)
    .map(|index| {
      json!({
          "name": format!("child{index}"),
          "kind": 13,
          "range": {
              "start": { "line": 0, "character": 0 },
              "end": { "line": 0, "character": 1 },
          },
          "selectionRange": {
              "start": { "line": 0, "character": 0 },
              "end": { "line": 0, "character": 1 },
          },
      })
    })
    .collect::<Vec<_>>();
  let answer = json!([{
      "name": parent.clone(),
      "kind": 12,
      "range": {
          "start": { "line": 0, "character": 0 },
          "end": { "line": 0, "character": 1 },
      },
      "selectionRange": {
          "start": { "line": 0, "character": 0 },
          "end": { "line": 0, "character": 1 },
      },
      "children": children,
  }]);
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    let heading = peer.answer_request("textDocument/documentSymbol", answer.clone());
    peer.expect("textDocument/didChange");
    peer.expect("textDocument/didSave");
    let folded = peer.answer_request("textDocument/documentSymbol", answer.clone());
    peer.expect("textDocument/didChange");
    peer.expect("textDocument/didSave");
    let folded_error = peer.answer_request("textDocument/documentSymbol", answer.clone());
    peer.expect("textDocument/didChange");
    peer.expect("textDocument/didSave");
    let single = peer.answer_request("textDocument/documentSymbol", answer);
    (peer, heading, folded, folded_error, single)
  });
  let call = |id: &str, selector: &str| {
    navigation_task(
      id,
      SYMBOLS,
      json!({
          "workspace": "proj",
          "path": "src/main.rs",
          "selector": [selector],
          "facts": true,
      }),
      5_000,
    )
  };
  let heading = answered(super::symbols(
    call("f1", "1-1"),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let folded = answered(super::symbols(
    call("f2", "folded:1-1"),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let folded_error = answered(super::symbols(
    call("f3", "folded:3-3"),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let single = answered(super::symbols(
    call("f4", "4102-4102"),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (peer, heading_request, folded_request, folded_error_request, single_request) =
    driven.join().expect("peer");
  let expected = json!({ "textDocument": { "uri": file_uri(&canonical).expect("file uri") } });
  for request in [
    &heading_request,
    &folded_request,
    &folded_error_request,
    &single_request,
  ] {
    assert_eq!(request["params"], expected);
  }
  drop(peer);
  let Terminal::Ok(value) = heading else {
    panic!("heading-only symbols");
  };
  let heading: LspSymbolsResult = serde_json::from_value(value).expect("symbols shape");
  assert_eq!(heading.page.text, "1:## rust-analyzer (8193 symbols)");
  assert_eq!(
    heading.servers,
    Some(Vec::new()),
    "the heading selects no facts"
  );
  let Terminal::Ok(value) = folded else {
    panic!("folded heading-only symbols");
  };
  let folded: LspSymbolsResult = serde_json::from_value(value).expect("symbols shape");
  assert_eq!(folded.page.text, "1:## rust-analyzer");
  assert_eq!(folded.page.total_lines, 3);
  assert_eq!(
    folded.servers,
    Some(Vec::new()),
    "the bounded failure heading selects no facts"
  );
  let Terminal::Ok(value) = folded_error else {
    panic!("folded error-line symbols");
  };
  let folded_error: LspSymbolsResult = serde_json::from_value(value).expect("symbols shape");
  assert!(folded_error.page.text.starts_with("3:error `overloaded`: "));
  let facts = folded_error.servers.expect("the selected failure line");
  assert_eq!(facts.len(), 1);
  assert_eq!(facts[0].server, SERVER);
  assert!(facts[0].symbols.is_empty());
  let error = facts[0]
    .error
    .as_ref()
    .expect("structured per-server error");
  assert_eq!(error.code, ErrorCode::Overloaded);
  assert_eq!(
    error.reason(),
    Some(vfs_render::lsp::REASON_LSP_SYMBOLS_TOO_LARGE)
  );
  let Terminal::Ok(value) = single else {
    panic!("single-row symbols");
  };
  let single: LspSymbolsResult = serde_json::from_value(value).expect("symbols shape");
  assert_eq!(single.page.total_lines, 8_197);
  assert_eq!(single.page.first_line, 4_102);
  assert_eq!(single.page.last_line, 4_102);
  assert!(single.page.text.contains("| child4096 | 13 |"));
  assert!(!single.page.text.contains("child4095"));
  assert!(!single.page.text.contains("child4097"));
  let facts = single.servers.expect("selected facts");
  assert_eq!(facts.len(), 1);
  assert_eq!(facts[0].symbols.len(), 1);
  let symbol = &facts[0].symbols[0];
  assert_eq!(symbol.name, "child4096");
  assert_eq!(symbol.container.as_deref(), Some(parent.as_str()));
  assert_eq!(symbol.path, shown);
  assert_eq!(symbol.line, 1);
  assert_eq!(symbol.column, 1);
  drop(services);
}

#[tokio::test]
async fn implementation_and_type_definition_ask_their_own_methods() {
  let (root, services, registry, peer) = served("lsp-flat-navigation");
  let text = "trait A {}\n";
  let (canonical, _document) = document(&root, text);
  let target = root.join("src").join("lib.rs");
  std::fs::write(&target, "struct S;\n").expect("write the target");
  let target = std::fs::canonicalize(&target).expect("canonical target");
  let target_uri = file_uri(&target).expect("file uri");
  let (sync, opened) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "trait A {}\n");
    sync.send(()).expect("the test is waiting");
    let implementation = peer.answer_request(
      "textDocument/implementation",
      json!([{
          "uri": target_uri.clone(),
          "range": {
              "start": { "line": 0, "character": 0 },
              "end": { "line": 0, "character": 8 },
          },
      }]),
    );
    let type_definition = peer.answer_request(
      "textDocument/typeDefinition",
      json!([{
          "uri": target_uri,
          "range": {
              "start": { "line": 0, "character": 7 },
              "end": { "line": 0, "character": 8 },
          },
      }]),
    );
    (peer, implementation, type_definition)
  });
  services.synced(
    "proj",
    &root,
    &[config()],
    &environment(),
    &canonical,
    text,
    &crate::fs::mutate::exclusive(),
  );
  wait_opened(&opened);
  let params = json!({
      "workspace": "proj",
      "path": "src/main.rs",
      "line": 1,
      "column": 1,
      "selector": ["raw"],
  });
  let implementation = answered(super::implementation(
    navigation_task("n1", IMPLEMENTATION, params.clone(), 5_000),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let type_definition = answered(super::type_definition(
    navigation_task("n2", TYPE_DEFINITION, params, 5_000),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (peer, implementation_request, type_definition_request) = driven.join().expect("peer");
  assert_eq!(
    implementation_request["method"],
    "textDocument/implementation"
  );
  assert_eq!(
    type_definition_request["method"],
    "textDocument/typeDefinition"
  );
  // A workspace call names the document and the hit it points at the way that
  // same target's `read` takes them back.
  let document_model = path::model(&canonical, Some(&root));
  let target_model = path::model(&target, Some(&root));
  for (terminal, expected_column) in [(implementation, 1), (type_definition, 8)] {
    let Terminal::Ok(value) = terminal else {
      panic!("a server that answered is a successful call");
    };
    let answer: sigil_protocol::rpc::lsp::LspLocationsResult =
      serde_json::from_value(value).expect("locations shape");
    assert_eq!(answer.path, document_model);
    assert_eq!(
      answer.page.text,
      format!(
        "## rust-analyzer (1 location)\n\
         \n\
         | Path | Line | Column |\n\
         | --- | --- | --- |\n\
         | {target_model} | 1 | {expected_column} |"
      )
    );
  }
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_symbol_with_an_occurrence_suffix_addresses_the_nth_match() {
  let (root, services, registry, peer) = served("lsp-flat-symbol-occurrence");
  let text = "let a = a + a;\n";
  let (canonical, _display) = document(&root, text);
  let (sync, opened) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "let a = a + a;\n");
    sync.send(()).expect("the test is waiting");
    let request = peer.answer_request("textDocument/definition", json!(null));
    (peer, request)
  });
  services.synced(
    "proj",
    &root,
    &[config()],
    &environment(),
    &canonical,
    text,
    &crate::fs::mutate::exclusive(),
  );
  wait_opened(&opened);
  let task = navigation_task(
    "n1",
    DEFINITION,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "a#2",
        "selector": ["raw"],
    }),
    5_000,
  );
  let terminal = answered(super::definition(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (peer, request) = driven.join().expect("peer");
  // The second `a` is the ninth character of the line, so the seventh UTF-16 unit.
  assert_eq!(
    request["params"]["position"],
    json!({ "line": 0, "character": 8 })
  );
  let Terminal::Ok(value) = terminal else {
    panic!("a null definition is a successful call");
  };
  let answer: sigil_protocol::rpc::lsp::LspLocationsResult =
    serde_json::from_value(value).expect("locations shape");
  // Nothing found is a section with an empty table, not a missing answer.
  assert_eq!(
    answer.page.text,
    "## rust-analyzer (0 locations)\n\n| Path | Line | Column |\n| --- | --- | --- |"
  );
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_symbol_that_does_not_occur_is_the_calls_error() {
  let (root, services, registry, peer) = served("lsp-flat-symbol-missing");
  document(&root, "fn main() {}\n");
  let task = navigation_task(
    "n1",
    DEFINITION,
    json!({ "workspace": "proj", "path": "src/main.rs", "line": 1, "symbol": "zzz" }),
    5_000,
  );
  let terminal = answered(super::definition(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Err(error) = terminal else {
    panic!("an absent symbol is not answered with a guess");
  };
  assert_eq!(error.code, ErrorCode::BadFrame);
  assert_eq!(error.reason(), Some("symbol_not_found"));
  let data = error.data.expect("structured data");
  assert_eq!(data["symbol"], "zzz");
  assert_eq!(data["occurrences"], 0);
  assert_eq!(data["line"], 1);
  drop(peer);
  services.stop_workspace("proj");
}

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

#[tokio::test]
async fn a_code_action_listing_reports_what_an_apply_would_do() {
  let (root, services, registry, peer) = served("lsp-flat-actions-list");
  let text = "fn main() {}\n";
  let (canonical, _document) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let (seen, request) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    let request = peer.answer_request(
      "textDocument/codeAction",
      json!([
          {
              "title": "Import `std::fmt`",
              "kind": "quickfix",
              "edit": edit(changes(&uri, json!([{
                  "range": {
                      "start": { "line": 0, "character": 0 },
                      "end": { "line": 0, "character": 0 },
                  },
                  "newText": "use std::fmt;\n",
              }]))),
              "command": {
                  "title": "Import `std::fmt`",
                  "command": "rust-analyzer.applySourceChange",
                  "arguments": [{ "where": "top" }],
              },
          },
          {
              "title": "Suppress this diagnostic",
              "command": { "title": "Suppress", "command": "suppress" },
              "disabled": { "reason": "no diagnostics here" },
          },
      ]),
    );
    seen.send(request).expect("the test is listening");
    peer
  });
  let task = navigation_task(
    "a1",
    CODE_ACTIONS,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "selector": ["raw"],
    }),
    5_000,
  );
  let terminal = answered(super::code_actions(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let sent = request
    .recv_timeout(Duration::from_secs(5))
    .expect("the server saw the request");
  // The action's range is the token at the position the caller named.
  assert_eq!(
    sent["params"]["range"],
    json!({
        "start": { "line": 0, "character": 3 },
        "end": { "line": 0, "character": 7 },
    })
  );
  let Terminal::Ok(value) = terminal else {
    panic!("a listing is an answer");
  };
  let answer: LspCodeActionsResult = serde_json::from_value(value).expect("actions shape");
  assert_eq!(answer.path, path::model(&canonical, Some(&root)));
  assert!(answer.applied.is_none(), "a listing is not an apply");
  assert_eq!(
    answer.page.text,
    "## rust-analyzer (2 actions)\n\
     \n\
     | # | Title | Kind | Disabled | Edit | Command |\n\
     | --- | --- | --- | --- | --- | --- |\n\
     | 1 | Import &#96;std::fmt&#96; | quickfix |  | edit | rust-analyzer.applySourceChange |\n\
     | 2 | Suppress this diagnostic |  | no diagnostics here |  | suppress |",
    "a command is named by the name inside its object, and a disabled action states why"
  );
  drop(driven.join().expect("peer"));
  services.stop_workspace("proj");
}

#[tokio::test]
async fn applying_a_code_action_edits_the_file_and_runs_its_command() {
  let (root, services, registry, peer) = served("lsp-flat-actions-apply");
  let text = "fn main() {}\n";
  let (canonical, _display) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let version = expect_open(&mut peer, "fn main() {}\n");
    let actions = peer.answer_request(
      "textDocument/codeAction",
      json!([{
          "title": "Import `std::fmt`",
          "kind": "quickfix",
          "edit": edit(changes(&uri, json!([{
              "range": {
                  "start": { "line": 0, "character": 0 },
                  "end": { "line": 0, "character": 0 },
              },
              "newText": "use std::fmt;\n",
          }]))),
          "command": {
              "title": "Import `std::fmt`",
              "command": "rust-analyzer.applySourceChange",
              "arguments": [{ "where": "top" }],
          },
      }]),
    );
    // The edited bytes reach the server under the next document version, then the
    // command the action carried is asked of the same server.
    let sync = peer.expect("textDocument/didChange");
    let changed = sync["params"]["contentChanges"][0]["text"]
      .as_str()
      .unwrap_or_default()
      .to_string();
    let changed_version = sync["params"]["textDocument"]["version"]
      .as_u64()
      .expect("a version");
    peer.expect("textDocument/didSave");
    let command = peer.answer_request("workspace/executeCommand", json!(null));
    (peer, version, actions, changed, changed_version, command)
  });
  let task = navigation_task(
    "a1",
    CODE_ACTIONS,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "apply": true,
        "query": "Import",
    }),
    5_000,
  );
  let terminal = answered(super::code_actions(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (_peer, version, _actions, changed, changed_version, command) = driven.join().expect("peer");
  assert_eq!(changed, "use std::fmt;\nfn main() {}\n");
  assert_eq!(changed_version, version + 1, "the edit is the next version");
  assert_eq!(
    command["params"],
    json!({
        "command": "rust-analyzer.applySourceChange",
        "arguments": [{ "where": "top" }],
    })
  );
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "use std::fmt;\nfn main() {}\n",
    "the edit is written, not just described"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("an applied action is an answer");
  };
  let answer: LspCodeActionsResult = serde_json::from_value(value).expect("actions shape");
  let applied = answer.applied.expect("an apply reports what it did");
  assert!(applied.applied);
  assert_eq!(applied.title, "Import `std::fmt`");
  assert_eq!(
    applied.command.as_deref(),
    Some("rust-analyzer.applySourceChange")
  );
  assert_eq!(applied.edits.len(), 1);
  assert_eq!(
    applied.edits[0].path,
    path::display(&Path::new("src").join("main.rs")),
    "the edit names the document the same workspace accepts back"
  );
  assert_eq!(
    applied.edits[0].edits,
    vec![LspTextEdit {
      start: sigil_protocol::rpc::lsp::LspPoint { line: 1, column: 1 },
      end: sigil_protocol::rpc::lsp::LspPoint { line: 1, column: 1 },
      new_text: "use std::fmt;\n".to_string(),
    }]
  );
  assert!(applied.operations.is_empty());
  assert!(applied.error.is_none());
  services.stop_workspace("proj");
}

#[tokio::test]
async fn an_apply_that_matches_no_action_lists_the_titles() {
  let (root, services, registry, peer) = served("lsp-flat-actions-missing");
  let text = "fn main() {}\n";
  let (canonical, _display) = document(&root, text);
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    peer.answer_request(
      "textDocument/codeAction",
      json!([{ "title": "Import `std::fmt`" }, { "title": "Inline variable" }]),
    );
    peer
  });
  let task = navigation_task(
    "a1",
    CODE_ACTIONS,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "column": 4,
        "apply": true,
        "query": "nothing like this",
    }),
    5_000,
  );
  let terminal = answered(super::code_actions(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Err(error) = terminal else {
    panic!("an unmatched apply is refused");
  };
  assert_eq!(error.code, ErrorCode::BadFrame);
  assert_eq!(error.reason(), Some("code_action_not_found"));
  let data = error.data.expect("structured data");
  assert_eq!(data["query"], "nothing like this");
  assert_eq!(
    data["available"],
    json!(["Import `std::fmt`", "Inline variable"])
  );
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn main() {}\n",
    "a refused apply writes nothing"
  );
  drop(driven.join().expect("peer"));
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_rename_preview_leaves_the_bytes_untouched() {
  let (root, services, registry, peer) = served("lsp-flat-rename-preview");
  let text = "fn main() {}\n";
  let (canonical, _display) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let (seen, request) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    let request = peer.answer_request(
      "textDocument/rename",
      edit(changes(
        &uri,
        json!([{
            "range": {
                "start": { "line": 0, "character": 3 },
                "end": { "line": 0, "character": 7 },
            },
            "newText": "start",
        }]),
      )),
    );
    seen.send(request).expect("the test is listening");
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
        "apply": false,
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let sent = request
    .recv_timeout(Duration::from_secs(5))
    .expect("the server saw the request");
  assert_eq!(sent["params"]["newName"], "start");
  assert_eq!(
    sent["params"]["position"],
    json!({ "line": 0, "character": 3 })
  );
  let Terminal::Ok(value) = terminal else {
    panic!("a preview is an answer");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(!answer.apply);
  assert!(!answer.applied, "a preview is never reported as applied");
  assert!(answer.error.is_none());
  assert_eq!(
    answer.path,
    path::display(&Path::new("src").join("main.rs"))
  );
  assert_eq!(
    std::fs::canonicalize(
      registry
        .resolve("proj", &answer.path)
        .expect("the answer routes back")
    )
    .expect("canonical document"),
    canonical,
    "the answer names the same document the same workspace accepts back"
  );
  assert_eq!(answer.edits.len(), 1);
  assert_eq!(
    answer.edits[0].path,
    path::display(&Path::new("src").join("main.rs"))
  );
  assert_eq!(
    answer.edits[0].edits,
    vec![LspTextEdit {
      start: sigil_protocol::rpc::lsp::LspPoint { line: 1, column: 4 },
      end: sigil_protocol::rpc::lsp::LspPoint { line: 1, column: 8 },
      new_text: "start".to_string(),
    }]
  );
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn main() {}\n",
    "a preview never writes"
  );
  drop(driven.join().expect("peer"));
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_rename_applies_the_edit_and_queues_the_new_version() {
  let (root, services, registry, peer) = served("lsp-flat-rename-apply");
  let text = "fn main() {}\n";
  let (canonical, _display) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let version = expect_open(&mut peer, "fn main() {}\n");
    peer.answer_request(
      "textDocument/rename",
      edit(changes(
        &uri,
        json!([{
            "range": {
                "start": { "line": 0, "character": 3 },
                "end": { "line": 0, "character": 7 },
            },
            "newText": "start",
        }]),
      )),
    );
    let sync = peer.expect("textDocument/didChange");
    let changed = sync["params"]["contentChanges"][0]["text"]
      .as_str()
      .unwrap_or_default()
      .to_string();
    let changed_version = sync["params"]["textDocument"]["version"]
      .as_u64()
      .expect("a version");
    peer.expect("textDocument/didSave");
    (peer, version, changed, changed_version)
  });
  // `apply` is absent: the default is to carry the rename out.
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (peer, version, changed, changed_version) = driven.join().expect("peer");
  assert_eq!(changed, "fn start() {}\n");
  assert_eq!(changed_version, version + 1);
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn start() {}\n"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("an applied rename is an answer");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(answer.apply);
  assert!(answer.applied);
  assert_eq!(
    answer.path,
    path::display(&Path::new("src").join("main.rs"))
  );
  assert!(answer.error.is_none());
  assert_eq!(answer.edits[0].edits[0].new_text, "start");
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_rename_file_preview_names_the_move_and_leaves_the_file() {
  let (root, services, registry, peer) = served("lsp-flat-rename-file-preview");
  // The node resolves both ends through the canonical root, so the expectations
  // below are canonical too.
  let root = std::fs::canonicalize(&root).expect("canonical root");
  let (from, _from_display) = document(&root, "fn main() {}\n");
  let import = root.join("src").join("lib.rs");
  std::fs::write(&import, "mod main;\n").expect("write the importing file");
  let import = std::fs::canonicalize(&import).expect("canonical import");
  let import_uri = file_uri(&import).expect("file uri");
  let (seen, request) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let request = peer.answer_request(
      "workspace/willRenameFiles",
      edit(changes(
        &import_uri,
        json!([{
            "range": {
                "start": { "line": 0, "character": 4 },
                "end": { "line": 0, "character": 8 },
            },
            "newText": "app",
        }]),
      )),
    );
    seen.send(request).expect("the test is listening");
    peer
  });
  let task = navigation_task(
    "f1",
    RENAME_FILE,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "new_name": "src/app.rs",
        "apply": false,
    }),
    5_000,
  );
  let terminal = answered(super::rename_file(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let sent = request
    .recv_timeout(Duration::from_secs(5))
    .expect("the server saw the request");
  assert_eq!(
    sent["params"]["files"][0]["oldUri"],
    file_uri(&from).expect("file uri")
  );
  assert_eq!(
    sent["params"]["files"][0]["newUri"],
    file_uri(&root.join("src").join("app.rs")).expect("file uri")
  );
  let Terminal::Ok(value) = terminal else {
    panic!("a preview is an answer");
  };
  let answer: LspRenameFileResult = serde_json::from_value(value).expect("rename file shape");
  assert!(!answer.apply);
  assert!(!answer.moved, "a preview moves nothing");
  assert!(answer.error.is_none());
  assert_eq!(
    answer.from,
    path::display(&Path::new("src").join("main.rs")),
    "the source is named the way the same workspace accepts it back"
  );
  assert_eq!(
    std::fs::canonicalize(
      registry
        .resolve("proj", &answer.from)
        .expect("the source routes back")
    )
    .expect("canonical document"),
    from,
    "the answer names the same document the same workspace accepts back"
  );
  assert_eq!(
    answer.to,
    path::display(&Path::new("src").join("app.rs")),
    "the destination is named even though it does not exist yet"
  );
  assert_eq!(
    path::display(
      &registry
        .resolve("proj", &answer.to)
        .expect("the destination routes back")
    ),
    path::display(&root.join("src").join("app.rs")),
    "the destination is the path the move will create"
  );
  assert_eq!(
    answer.edits,
    vec![sigil_protocol::rpc::lsp::LspFileEdits {
      path: path::display(&Path::new("src").join("lib.rs")),
      edits: vec![LspTextEdit {
        start: sigil_protocol::rpc::lsp::LspPoint { line: 1, column: 5 },
        end: sigil_protocol::rpc::lsp::LspPoint { line: 1, column: 9 },
        new_text: "app".to_string(),
      }],
    }]
  );
  assert!(answer.operations.is_empty());
  assert!(from.exists(), "a preview never moves the file");
  assert!(!root.join("src").join("app.rs").exists());
  assert_eq!(
    std::fs::read_to_string(&import).expect("the importing file"),
    "mod main;\n",
    "a preview never rewrites an import"
  );
  drop(driven.join().expect("peer"));
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_rename_file_moves_the_file_and_rewrites_the_import() {
  let (root, services, registry, peer) = served("lsp-flat-rename-file-apply");
  let root = std::fs::canonicalize(&root).expect("canonical root");
  let (from, _from_display) = document(&root, "fn main() {}\n");
  let import = root.join("src").join("lib.rs");
  std::fs::write(&import, "mod main;\n").expect("write the importing file");
  let import = std::fs::canonicalize(&import).expect("canonical import");
  let import_uri = file_uri(&import).expect("file uri");
  let to = root.join("src").join("app.rs");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    peer.answer_request(
      "workspace/willRenameFiles",
      edit(changes(
        &import_uri,
        json!([{
            "range": {
                "start": { "line": 0, "character": 4 },
                "end": { "line": 0, "character": 8 },
            },
            "newText": "app",
        }]),
      )),
    );
    // The import rewrite is a document change like any other: it is written and
    // queued for the servers that hold the file before the move happens.
    let sync = peer.expect("textDocument/didOpen");
    let rewritten = sync["params"]["textDocument"]["text"]
      .as_str()
      .unwrap_or_default()
      .to_string();
    peer.expect("textDocument/didSave");
    (peer, rewritten)
  });
  let task = navigation_task(
    "f1",
    RENAME_FILE,
    json!({ "workspace": "proj", "path": "src/main.rs", "new_name": "src/app.rs" }),
    5_000,
  );
  let terminal = answered(super::rename_file(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (peer, rewritten) = driven.join().expect("peer");
  assert_eq!(rewritten, "mod app;\n", "the import names the new file");
  assert_eq!(
    std::fs::read_to_string(&import).expect("the importing file"),
    "mod app;\n"
  );
  assert!(!from.exists(), "the old name is gone");
  assert_eq!(
    std::fs::read_to_string(&to).expect("the moved file"),
    "fn main() {}\n",
    "the bytes travel with the file"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("an applied move is an answer");
  };
  let answer: LspRenameFileResult = serde_json::from_value(value).expect("rename file shape");
  assert!(answer.apply);
  assert!(answer.moved);
  assert_eq!(
    answer.from,
    path::display(&Path::new("src").join("main.rs"))
  );
  assert_eq!(answer.to, path::display(&Path::new("src").join("app.rs")));
  assert!(answer.error.is_none());
  assert_eq!(answer.edits[0].edits[0].new_text, "app");
  assert!(matches!(
    answer.edits[0].edits[0].start,
    sigil_protocol::rpc::lsp::LspPoint { line: 1, column: 5 }
  ));
  assert_eq!(
    answer.operations.first().map(|operation| operation.kind),
    None,
    "the move was this node's own step, not a server file operation"
  );
  drop(peer);
  services.stop_workspace("proj");
}

/// One rename edit that replaces `main` with `start` on the first line.
fn rename_main(uri: &str) -> serde_json::Value {
  edit(changes(
    uri,
    json!([{
        "range": {
            "start": { "line": 0, "character": 3 },
            "end": { "line": 0, "character": 7 },
        },
        "newText": "start",
    }]),
  ))
}

#[tokio::test]
async fn a_workspace_edit_that_names_both_spellings_is_applied_once() {
  // A server that answers with `documentChanges` may repeat the same text edits in
  // the legacy `changes` map. Applying both would rewrite one rename twice.
  let (root, services, registry, peer) = served("lsp-flat-both-forms");
  let text = "fn main() {}\n";
  let (canonical, _display) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    let mut answer = edit(changes(
      &uri,
      json!([{
          "range": {
              "start": { "line": 0, "character": 3 },
              "end": { "line": 0, "character": 7 },
          },
          "newText": "other",
      }]),
    ));
    answer["documentChanges"] = json!([{
        "textDocument": { "uri": uri },
        "edits": [{
            "range": {
                "start": { "line": 0, "character": 3 },
                "end": { "line": 0, "character": 7 },
            },
            "newText": "start",
        }],
    }]);
    peer.answer_request("textDocument/rename", answer);
    let sync = peer.expect("textDocument/didChange");
    let changed = sync["params"]["contentChanges"][0]["text"]
      .as_str()
      .unwrap_or_default()
      .to_string();
    peer.expect("textDocument/didSave");
    (peer, changed)
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (_peer, changed) = driven.join().expect("peer");
  assert_eq!(
    changed, "fn start() {}\n",
    "one spelling is applied, not two"
  );
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn start() {}\n"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("an applied rename is an answer");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(answer.applied);
  assert!(answer.error.is_none());
  assert_eq!(
    answer.path,
    path::display(&Path::new("src").join("main.rs"))
  );
  assert_eq!(answer.edits.len(), 1);
  assert_eq!(answer.edits[0].edits.len(), 1);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_rename_computed_against_a_superseded_version_writes_nothing() {
  // The server names the version it computed the edit against; this node has already
  // queued a newer one, so the edit describes replaced bytes.
  let (root, services, registry, peer) = served("lsp-flat-rename-stale");
  let text = "fn main() {}\n";
  let (canonical, _display) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let version = expect_open(&mut peer, "fn main() {}\n");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "textDocument": { "uri": uri, "version": version - 1 },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "start",
              }],
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn main() {}\n",
    "a stale edit changes nothing"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("a refused apply still describes the edit");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(!answer.applied);
  assert_eq!(
    answer.path,
    path::display(&Path::new("src").join("main.rs"))
  );
  let error = answer.error.expect("the refusal is reported");
  assert_eq!(error.code, ErrorCode::Gone);
  assert_eq!(
    error.reason(),
    Some(crate::workspace::lsp::REASON_STALE_LSP_VERSION)
  );
  let data = error.data.expect("structured data");
  assert_eq!(data["version"], json!(0));
  assert_eq!(data["current"], json!(1));
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_write_that_lands_before_the_rename_answers_refuses_the_edit() {
  // The request was computed against the version this call queued. A write landing
  // between the request and its answer replaces those bytes, and the answer must not
  // be applied to text the server never saw.
  let (root, services, registry, peer) = served("lsp-flat-rename-race");
  let text = "fn main() {}\n";
  let (canonical, display) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let (seen, requests) = std::sync::mpsc::channel();
  let (go, proceed) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    let request = peer.expect("textDocument/rename");
    let id = request["id"].clone();
    seen.send(()).expect("the test is listening");
    proceed
      .recv_timeout(Duration::from_secs(5))
      .expect("the test wrote");
    // The superseding write queued a `didChange` and a `didSave` in between, so the
    // answer is written straight to the request that is already in hand.
    peer.send(json!({ "jsonrpc": "2.0", "id": id, "result": rename_main(&uri) }));
    peer
  });
  let writer = {
    let services = Arc::clone(&services);
    let root = root.clone();
    let canonical = canonical.clone();
    let display = display.clone();
    std::thread::spawn(move || {
      requests
        .recv_timeout(Duration::from_secs(5))
        .expect("the rename was sent");
      let ordered = crate::fs::mutate::exclusive();
      let watch = crate::observe::Watch::new();
      crate::fs::mutate::write_ordered(
        &sigil_protocol::rpc::fs::FsWriteParams {
          path: display.clone(),
          content: "fn other() {}\n".to_string(),
          precondition: None,
          workspace: None,
          format: None,
        },
        &watch,
        &ordered,
      )
      .expect("the superseding write");
      services.synced(
        "proj",
        &root,
        &[config()],
        &environment(),
        &canonical,
        "fn other() {}\n",
        &ordered,
      );
      drop(ordered);
      go.send(()).expect("the peer answers now");
    })
  };
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  writer.join().expect("the writer");
  let _peer = driven.join().expect("peer");
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn other() {}\n",
    "the superseding write is what stays on disk"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("a refused apply still describes the edit");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(!answer.applied);
  let error = answer.error.expect("the refusal is reported");
  assert_eq!(
    error.reason(),
    Some(crate::workspace::lsp::REASON_STALE_LSP_VERSION)
  );
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_rename_file_edit_that_deletes_outside_the_workspace_is_refused() {
  // A recursive delete outside the workspace is the destructive case: it is refused
  // while the answer is still only a description, before any step is read or run.
  let (root, services, registry, peer) = served("lsp-flat-delete-outside");
  let text = "fn main() {}\n";
  let (canonical, _display) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let outside = crate::test_support::temp_dir("lsp-flat-delete-outside-target");
  let kept = outside.join("keep.rs");
  std::fs::write(&kept, "kept\n").expect("write the outside file");
  let outside_uri = file_uri(&outside).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    peer.answer_request(
      "workspace/willRenameFiles",
      json!({
          "documentChanges": [{
              "textDocument": { "uri": uri },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "start",
              }],
          }, {
              "kind": "delete",
              "uri": outside_uri,
              "options": { "recursive": true },
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "f1",
    RENAME_FILE,
    json!({ "workspace": "proj", "path": "src/main.rs", "new_name": "src/app.rs" }),
    5_000,
  );
  let terminal = answered(super::rename_file(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  let Terminal::Err(error) = terminal else {
    panic!("a workspace edit is confined before it is applied");
  };
  assert_eq!(error.code, ErrorCode::PathInvalid);
  assert_eq!(error.reason(), Some(REASON_ESCAPES_WORKSPACE));
  assert!(kept.exists(), "an outside tree is never removed");
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn main() {}\n",
    "the edit beside the refused step never landed"
  );
  assert!(canonical.exists());
  assert!(!root.join("src").join("app.rs").exists());
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_rename_whose_later_step_fails_writes_nothing_at_all() {
  // The first step is a valid edit; the second names a file that already exists and
  // asked not to be replaced. The whole edit is decided before anything changes, so
  // the first step must not land behind an `applied: false`.
  let (root, services, registry, peer) = served("lsp-flat-rename-later");
  let text = "fn main() {}\n";
  let (canonical, _display) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let existing = root.join("src").join("lib.rs");
  std::fs::write(&existing, "mod main;\n").expect("write the existing file");
  let existing_uri = file_uri(&existing).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "textDocument": { "uri": uri },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "start",
              }],
          }, {
              "kind": "create",
              "uri": existing_uri,
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn main() {}\n",
    "the earlier step never landed"
  );
  assert_eq!(
    std::fs::read_to_string(&existing).expect("the existing file"),
    "mod main;\n",
    "the refused step changed nothing either"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("a refused apply still describes the edit");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(!answer.applied);
  assert_eq!(
    answer.path,
    path::display(&Path::new("src").join("main.rs"))
  );
  let error = answer.error.expect("the refusal is reported");
  assert_eq!(error.reason(), Some(REASON_ALREADY_EXISTS));
  assert_eq!(answer.edits.len(), 1, "the edit is still described");
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_disabled_code_action_is_refused_before_its_edit_or_command() {
  let (root, services, registry, peer) = served("lsp-flat-actions-disabled");
  let text = "fn main() {}\n";
  let (canonical, display) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let created = root.join("src").join("created.rs");
  let created_uri = file_uri(&created).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    peer.answer_request(
      "textDocument/codeAction",
      json!([{
          "title": "Rewrite the module",
          "kind": "quickfix",
          "edit": { "documentChanges": [{
              "textDocument": { "uri": uri },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "start",
              }],
          }, {
              "kind": "create",
              "uri": created_uri,
          }]},
          "command": { "title": "Rewrite", "command": "rewriteModule" },
          "disabled": { "reason": "the module is pinned" },
      }]),
    );
    peer
  });
  let task = navigation_task(
    "a1",
    CODE_ACTIONS,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "apply": true,
        "query": "Rewrite",
    }),
    5_000,
  );
  let terminal = answered(super::code_actions(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  let Terminal::Err(error) = terminal else {
    panic!("a disabled action is refused");
  };
  assert_eq!(error.code, ErrorCode::PreconditionFailed);
  assert_eq!(error.reason(), Some("code_action_disabled"));
  let data = error.data.expect("structured data");
  assert_eq!(data["title"], "Rewrite the module");
  assert_eq!(data["disabled"], "the module is pinned");
  assert_eq!(data["query"], "Rewrite");
  assert_eq!(data["path"], display);
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn main() {}\n",
    "a disabled action's edit never lands"
  );
  assert!(
    !created.exists(),
    "a disabled action's create never happens either"
  );
  services.stop_workspace("proj");
}

#[tokio::test]
async fn every_server_that_handles_the_file_answers_a_move() {
  // One server answering `null` must not suppress the other's importer rewrite.
  let (root, services, registry, peer, other) = served_pair("lsp-flat-rename-file-pair");
  let root = std::fs::canonicalize(&root).expect("canonical root");
  let (from, _from_display) = document(&root, "fn main() {}\n");
  let import = root.join("src").join("lib.rs");
  std::fs::write(&import, "mod main;\n").expect("write the importing file");
  let import = std::fs::canonicalize(&import).expect("canonical import");
  let import_uri = file_uri(&import).expect("file uri");
  let to = root.join("src").join("app.rs");
  let silent = std::thread::spawn(move || {
    let mut peer = other;
    peer.expect_initialize();
    peer.expect("initialized");
    peer.answer_request("workspace/willRenameFiles", json!(null));
    peer
  });
  let answering = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    peer.answer_request(
      "workspace/willRenameFiles",
      edit(changes(
        &import_uri,
        json!([{
            "range": {
                "start": { "line": 0, "character": 4 },
                "end": { "line": 0, "character": 8 },
            },
            "newText": "app",
        }]),
      )),
    );
    peer
  });
  let task = navigation_task(
    "f1",
    RENAME_FILE,
    json!({ "workspace": "proj", "path": "src/main.rs", "new_name": "src/app.rs" }),
    5_000,
  );
  let terminal = answered(super::rename_file(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  // Both threads only return once their server answered the move, so joining proves
  // every entry that handles the file was asked.
  let _silent = silent.join().expect("the silent peer answered the move");
  let _answering = answering
    .join()
    .expect("the answering peer answered the move");
  assert_eq!(
    std::fs::read_to_string(&import).expect("the importing file"),
    "mod app;\n",
    "the silent server did not suppress the rewrite"
  );
  assert!(!from.exists(), "the old name is gone");
  assert_eq!(
    std::fs::read_to_string(&to).expect("the moved file"),
    "fn main() {}\n"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("an applied move is an answer");
  };
  let answer: LspRenameFileResult = serde_json::from_value(value).expect("rename file shape");
  assert!(answer.moved);
  assert!(answer.error.is_none());
  assert_eq!(
    answer.from,
    path::display(&Path::new("src").join("main.rs"))
  );
  assert_eq!(answer.to, path::display(&Path::new("src").join("app.rs")));
  assert_eq!(answer.edits.len(), 1);
  assert_eq!(
    answer.edits[0].path,
    path::display(&Path::new("src").join("lib.rs"))
  );
  assert_eq!(answer.edits[0].edits[0].new_text, "app");
  services.stop_workspace("proj");
}

#[tokio::test]
async fn an_ordered_create_then_its_edit_is_applied_in_sequence() {
  // A server may create a file and then edit it in one ordered list. The edit has
  // nothing to read until the create has landed, so the steps are decided as they
  // are carried out rather than all against the disk the edit found.
  let (root, services, registry, peer) = served("lsp-flat-create-then-edit");
  let _ = document(&root, "fn main() {}\n");
  let created = root.join("src").join("created.rs");
  let created_uri = file_uri(&created).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "kind": "create",
              "uri": created_uri,
          }, {
              "textDocument": { "uri": created_uri },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 0 },
                      "end": { "line": 0, "character": 0 },
                  },
                  "newText": "pub fn created() {}\n",
              }],
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  assert_eq!(
    std::fs::read_to_string(&created).expect("the created file"),
    "pub fn created() {}\n",
    "the create landed before the edit that reads it"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("an applied edit is an answer");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(answer.applied);
  assert!(answer.error.is_none());
  assert_eq!(answer.edits.len(), 1);
  assert_eq!(
    answer.edits[0].path,
    path::display(&Path::new("src").join("created.rs"))
  );
  assert_eq!(answer.operations.len(), 1);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn an_ordered_move_then_its_edit_is_applied_in_sequence() {
  // The same ordering rule for a move: the edit names the file at its new path and
  // can only be read once the move has landed.
  let (root, services, registry, peer) = served("lsp-flat-move-then-edit");
  let root = std::fs::canonicalize(&root).expect("canonical root");
  let _ = document(&root, "fn main() {}\n");
  let from = root.join("src").join("lib.rs");
  std::fs::write(&from, "mod main;\n").expect("write the moved file");
  let from_uri = file_uri(&from).expect("file uri");
  let to = root.join("src").join("app.rs");
  let to_uri = file_uri(&to).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "kind": "rename",
              "oldUri": from_uri,
              "newUri": to_uri,
          }, {
              "textDocument": { "uri": to_uri },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 4 },
                      "end": { "line": 0, "character": 8 },
                  },
                  "newText": "app",
              }],
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  assert!(!from.exists(), "the move landed");
  assert_eq!(
    std::fs::read_to_string(&to).expect("the moved file"),
    "mod app;\n",
    "the edit landed on the moved file"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("an applied edit is an answer");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(answer.applied);
  assert!(answer.error.is_none());
  assert_eq!(answer.edits.len(), 1);
  assert_eq!(
    answer.edits[0].path,
    path::display(&Path::new("src").join("app.rs"))
  );
  services.stop_workspace("proj");
}

#[cfg(unix)]
#[tokio::test]
async fn a_move_that_puts_a_link_over_a_later_target_is_not_followed() {
  // The confinement of a step is checked against the disk the earlier steps of the
  // same edit produced: a move may put a link at a path a later edit names, and that
  // edit must not write through it to wherever the link points.
  let (root, services, registry, peer) = served("lsp-flat-link-smuggle");
  let root = std::fs::canonicalize(&root).expect("canonical root");
  let _ = document(&root, "fn main() {}\n");
  let outside = crate::test_support::temp_dir("lsp-flat-link-smuggle-target");
  let victim = outside.join("victim.rs");
  std::fs::write(&victim, "outside\n").expect("write the outside file");
  let link = root.join("src").join("link.rs");
  std::os::unix::fs::symlink(&victim, &link).expect("link");
  let link_uri = file_uri(&link).expect("file uri");
  let target = root.join("src").join("target.rs");
  let target_uri = file_uri(&target).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "kind": "rename",
              "oldUri": link_uri,
              "newUri": target_uri,
          }, {
              "textDocument": { "uri": target_uri },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 0 },
                      "end": { "line": 0, "character": 0 },
                  },
                  "newText": "pwned\n",
              }],
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  assert_eq!(
    std::fs::read_to_string(&victim).expect("the outside file"),
    "outside\n",
    "nothing was written through the link"
  );
  assert!(
    std::fs::symlink_metadata(&link).is_ok_and(|metadata| metadata.file_type().is_symlink()),
    "the refused step rolled the move back"
  );
  assert!(!target.exists(), "the link is not left at the later target");
  let Terminal::Ok(value) = terminal else {
    panic!("a refused apply still describes the edit");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(!answer.applied);
  let error = answer.error.expect("the refusal is reported");
  assert_eq!(error.reason(), Some(REASON_ESCAPES_WORKSPACE));
  assert_eq!(
    error.data.expect("structured data")["detail"],
    "symlink_target"
  );
  services.stop_workspace("proj");
}

#[cfg(unix)]
#[tokio::test]
async fn a_tree_walk_that_stops_halfway_is_reported_as_applied() {
  // A recursive removal that stops halfway has already changed the workspace and no
  // `Undo` can describe it, so the call reports `applied: true` with the remaining
  // change named — never `applied: false` over a tree that lost entries.
  use std::os::unix::fs::PermissionsExt;

  // Root bypasses the permission that stops the walk, and there is nothing to
  // observe then.
  if unsafe { libc::geteuid() } == 0 {
    return;
  }
  let (root, services, registry, peer) = served("lsp-flat-partial-delete");
  let root = std::fs::canonicalize(&root).expect("canonical root");
  let (canonical, _display) = document(&root, "fn main() {}\n");
  let main_uri = file_uri(&canonical).expect("file uri");
  // `ro` cannot lose `sub`, but `sub` can lose its file: the walk removes the file
  // and then fails on the directory, which is a real partial removal.
  let tree = root.join("src").join("tree");
  let ro = tree.join("ro");
  let sub = ro.join("sub");
  std::fs::create_dir_all(&sub).expect("tree");
  std::fs::write(sub.join("file.rs"), "kept\n").expect("seed the file");
  std::fs::set_permissions(&ro, std::fs::Permissions::from_mode(0o555)).expect("chmod");
  let tree_display = path::display(&tree);
  let tree_uri = file_uri(&tree).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "textDocument": { "uri": main_uri },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "start",
              }],
          }, {
              "kind": "delete",
              "uri": tree_uri,
              "options": { "recursive": true },
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  std::fs::set_permissions(&ro, std::fs::Permissions::from_mode(0o755)).expect("restore");
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the document"),
    "fn main() {}\n",
    "the landed edit was rolled back"
  );
  assert!(
    !sub.join("file.rs").exists(),
    "the walk removed part of the tree"
  );
  assert!(
    sub.exists(),
    "the tree it could not finish removing remains"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("a refused apply still describes the edit");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(
    answer.applied,
    "a step that landed partly is applied, not denied"
  );
  let error = answer.error.expect("the failure is reported");
  let data = error.data.expect("structured data");
  assert_eq!(data["partial"], json!(true));
  assert_eq!(
    data["landed"],
    json!([tree_display]),
    "the tree that may have lost entries is named"
  );
  services.stop_workspace("proj");
}

/// A served workspace whose document is one version past its first sync: the call
/// under test hands out version 2, so version 1 is genuinely superseded.
///
/// The peer must consume the setup sync (`expect_open`), then the call's own
/// `didChange`/`didSave`, before it answers the request.
fn served_with_superseded_version(
  label: &str,
) -> (
  PathBuf,
  Arc<LspRuntime>,
  Arc<Registry>,
  Peer,
  PathBuf,
  String,
) {
  let (root, services, registry, peer) = served(label);
  let (canonical, _display) = document(&root, "fn main() {}\n");
  services.synced(
    "proj",
    &root,
    &[config()],
    &environment(),
    &canonical,
    "fn main() {}\n",
    &crate::fs::mutate::exclusive(),
  );
  let model = path::model(&canonical, Some(&root));
  (root, services, registry, peer, canonical, model)
}

#[tokio::test]
async fn repeated_edits_naming_the_same_accepted_version_still_apply() {
  // A server may send several entries for one document, all computed against the
  // same bytes. The node's own write between them must not turn the second into a
  // stale answer.
  let (root, services, registry, peer) = served("lsp-flat-same-version-twice");
  let (canonical, _display) = document(&root, "fn main() {}\n");
  let uri = file_uri(&canonical).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let version = expect_open(&mut peer, "fn main() {}\n");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "textDocument": { "uri": uri, "version": version },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "start",
              }],
          }, {
              "textDocument": { "uri": uri, "version": version },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 8 },
                  },
                  "newText": "begin",
              }],
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn begin() {}\n",
    "both entries were applied in order"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("an applied edit is an answer");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(answer.applied);
  assert!(answer.error.is_none());
  assert_eq!(
    answer.path,
    path::display(&Path::new("src").join("main.rs"))
  );
  assert_eq!(answer.edits.len(), 2, "one entry per server step");
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_write_exempts_only_the_version_it_superseded() {
  // The first entry is accepted at version 2 and writes; version 1 was replaced
  // before the call ever started, so the second entry is stale and refused.
  let (_root, services, registry, peer, canonical, model) =
    served_with_superseded_version("lsp-flat-write-then-stale");
  let uri = file_uri(&canonical).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    let sync = peer.expect("textDocument/didChange");
    let version = sync["params"]["textDocument"]["version"]
      .as_u64()
      .expect("a version");
    peer.expect("textDocument/didSave");
    assert_eq!(version, 2, "the setup sync is version 1");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "textDocument": { "uri": uri, "version": version },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "start",
              }],
          }, {
              "textDocument": { "uri": uri, "version": 1 },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "other",
              }],
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn main() {}\n",
    "the accepted write was rolled back"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("a refused apply still describes the edit");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(!answer.applied);
  assert_eq!(answer.path, model);
  let error = answer.error.expect("the refusal is reported");
  assert_eq!(
    error.reason(),
    Some(crate::workspace::lsp::REASON_STALE_LSP_VERSION)
  );
  let data = error.data.expect("structured data");
  assert_eq!(data["version"], json!(1), "the stale version is named");
  assert_eq!(data["current"], json!(3));
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_no_op_does_not_exempt_a_stale_version() {
  // A step that changed nothing recorded nothing, so it cannot excuse a later entry
  // computed against replaced bytes.
  let (_root, services, registry, peer, canonical, model) =
    served_with_superseded_version("lsp-flat-noop-then-stale");
  let uri = file_uri(&canonical).expect("file uri");
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    let sync = peer.expect("textDocument/didChange");
    let version = sync["params"]["textDocument"]["version"]
      .as_u64()
      .expect("a version");
    peer.expect("textDocument/didSave");
    assert_eq!(version, 2, "the setup sync is version 1");
    peer.answer_request(
      "textDocument/rename",
      json!({
          "documentChanges": [{
              "textDocument": { "uri": uri, "version": version },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "main",
              }],
          }, {
              "textDocument": { "uri": uri, "version": 1 },
              "edits": [{
                  "range": {
                      "start": { "line": 0, "character": 3 },
                      "end": { "line": 0, "character": 7 },
                  },
                  "newText": "other",
              }],
          }],
      }),
    );
    peer
  });
  let task = navigation_task(
    "r1",
    RENAME,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "new_name": "start",
    }),
    5_000,
  );
  let terminal = answered(super::rename(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let _peer = driven.join().expect("peer");
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn main() {}\n",
    "nothing was written"
  );
  let Terminal::Ok(value) = terminal else {
    panic!("a refused apply still describes the edit");
  };
  let answer: LspRenameResult = serde_json::from_value(value).expect("rename shape");
  assert!(!answer.applied);
  assert_eq!(answer.path, model);
  let error = answer.error.expect("the refusal is reported");
  assert_eq!(
    error.reason(),
    Some(crate::workspace::lsp::REASON_STALE_LSP_VERSION)
  );
  let data = error.data.expect("structured data");
  assert_eq!(data["version"], json!(1), "the stale version is named");
  assert_eq!(
    data["current"],
    json!(2),
    "the no-op left the version where the call queued it"
  );
  services.stop_workspace("proj");
}

#[tokio::test]
async fn navigation_facts_carry_selected_complete_rows_and_partial_failures() {
  let (root, services, registry, peer, other_peer) = served_pair("lsp-facts-navigation");
  let root = std::fs::canonicalize(&root).expect("canonical root");
  let text = "// 😀x\nfn main() {}\n";
  std::fs::write(root.join("src").join("main.rs"), text).expect("write document");
  let target = root.join("src").join("lib.rs");
  std::fs::write(&target, "// 😀x\n").expect("write target");
  let target_uri = file_uri(&target).expect("target uri");
  let target_model = path::model(&target, Some(&root));
  let (sync, opened) = std::sync::mpsc::channel();
  let answer_locations = json!([
      {
          "uri": target_uri,
          "range": {
              "start": { "line": 0, "character": 5 },
              "end": { "line": 0, "character": 6 },
          },
      },
      {
          "uri": target_uri,
          "range": {
              "start": { "line": 0, "character": 5 },
              "end": { "line": 0, "character": 6 },
          },
      },
  ]);
  let driven = std::thread::spawn({
    let sync = sync.clone();
    move || {
      let mut peer = peer;
      peer.expect_initialize();
      peer.expect("initialized");
      expect_open(&mut peer, text);
      sync.send(()).expect("opened");
      peer.answer_request("textDocument/definition", answer_locations);
      peer
    }
  });
  let failing = std::thread::spawn(move || {
    let mut peer = other_peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, text);
    sync.send(()).expect("opened");
    let request = peer.expect("textDocument/definition");
    let id = request["id"].clone();
    peer.send(json!({
        "jsonrpc": "2.0",
        "id": id,
        "error": { "code": -32603, "message": "index unavailable" },
    }));
    peer
  });
  services.synced(
    "proj",
    &root,
    &[config(), second()],
    &environment(),
    &root.join("src").join("main.rs"),
    text,
    &crate::fs::mutate::exclusive(),
  );
  wait_opened(&opened);
  wait_opened(&opened);
  let task = navigation_task(
    "n1",
    DEFINITION,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "column": 5,
        "selector": ["raw"],
        "facts": true,
    }),
    5_000,
  );
  let terminal = answered(super::definition(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  drop(driven.join().expect("peer"));
  drop(failing.join().expect("other peer"));
  let Terminal::Ok(value) = terminal else {
    panic!("a navigation answer with facts is a success");
  };
  let answer: sigil_protocol::rpc::lsp::LspLocationsResult =
    serde_json::from_value(value).expect("locations shape");
  let servers = answer.servers.expect("facts requested");
  let ra = servers
    .iter()
    .find(|server| server.server == SERVER)
    .expect("the successful server keeps its facts");
  assert_eq!(ra.locations.len(), 2, "duplicate rows are kept in order");
  for location in &ra.locations {
    assert_eq!(location.path, target_model);
    assert_eq!(
      (location.line, location.column),
      (1, 5),
      "characters not UTF-16"
    );
  }
  assert!(ra.error.is_none());
  let failed = servers
    .iter()
    .find(|server| server.server == OTHER)
    .expect("the failed server's selected error line is kept");
  assert!(failed.locations.is_empty());
  let error = failed.error.as_ref().expect("server failure");
  assert!(error.message.contains("index unavailable"), "{error:?}");
  drop(services);
}

#[tokio::test]
async fn heading_only_navigation_facts_leak_no_rows_and_absent_facts_stay_absent() {
  let (root, services, registry, peer) = served("lsp-facts-heading");
  let text = "// 😀x\nfn main() {}\n";
  let target = root.join("src").join("lib.rs");
  std::fs::write(&target, "// 😀x\n").expect("write target");
  let target_uri = file_uri(&target).expect("target uri");
  let (sync, opened) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, text);
    sync.send(()).expect("opened");
    let answer = json!([{
        "uri": target_uri,
        "range": {
            "start": { "line": 0, "character": 5 },
            "end": { "line": 0, "character": 6 },
        },
    }]);
    peer.answer_request("textDocument/definition", answer.clone());
    peer.answer_request("textDocument/definition", answer);
    peer
  });
  services.synced(
    "proj",
    &root,
    &[config()],
    &environment(),
    &root.join("src").join("main.rs"),
    text,
    &crate::fs::mutate::exclusive(),
  );
  wait_opened(&opened);
  let call = |selector: serde_json::Value, facts: Option<bool>| {
    let mut params = json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "column": 5,
        "selector": selector,
    });
    if let Some(facts) = facts {
      params["facts"] = json!(facts);
    }
    navigation_task("n1", DEFINITION, params, 5_000)
  };
  let plain = answered(super::definition(
    call(json!(["raw"]), None),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let heading = answered(super::definition(
    call(json!(["1-1"]), Some(true)),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  drop(driven.join().expect("peer"));
  let Terminal::Ok(value) = plain else {
    panic!("plain navigation");
  };
  let plain: sigil_protocol::rpc::lsp::LspLocationsResult =
    serde_json::from_value(value).expect("locations shape");
  assert!(plain.servers.is_none(), "absent facts remain off the wire");
  let Terminal::Ok(value) = heading else {
    panic!("heading-only navigation");
  };
  let heading: sigil_protocol::rpc::lsp::LspLocationsResult =
    serde_json::from_value(value).expect("locations shape");
  assert_eq!(
    heading.servers,
    Some(Vec::new()),
    "a heading-only page carries no page-outside locations"
  );
  drop(services);
}
