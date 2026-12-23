//! Raw LSP requests and sealed large replies, driven through the streaming entry.
//!
//! Every test speaks to a controlled peer: a request payload passes through
//! unchanged, a refused method names the server's error, and a reply past the
//! inline budget is sealed once so later pages read the stored copy.

use sigil_protocol::rpc::lsp::LspRequestResult;

use super::*;

/// The method this module drives, as the dispatcher names it.
const REQUEST: &str = sigil_protocol::rpc::methods::METHOD_LSP_REQUEST;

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
  assert_eq!(answer.result_bytes, None);
  assert_eq!(answer.result_lines, None);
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
  assert_eq!(answer.result_lines, Some(3_000));
  assert!(
    answer.result_bytes.is_some_and(|bytes| bytes > 0),
    "the sealed answer names the bytes the store kept"
  );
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
