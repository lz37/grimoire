//! The two selector dialects: the item page this protocol always sent, and the
//! rendered text document a `logical` profile reads.
//!
//! Every assertion is a consumer's: the same bare selector has two meanings, the
//! logical one honours the shared line grammar (default folded window, `folded:`
//! ranges, `raw`, continuation), and a call without the profile carries no page.

use std::future::Future;
use std::path::{Path, PathBuf};

use sigil_protocol::rpc::lsp::{
  LspCodeActionsResult, LspDiagnosticsResult, LspHoverResult, LspLocationsResult,
};
use vfs_core::fold::{CONTINUATION, fold_line};

use super::*;

const DEFINITION: &str = sigil_protocol::rpc::methods::METHOD_LSP_DEFINITION;
const HOVER: &str = sigil_protocol::rpc::methods::METHOD_LSP_HOVER;
const REFERENCES: &str = sigil_protocol::rpc::methods::METHOD_LSP_REFERENCES;
const CODE_ACTIONS: &str = sigil_protocol::rpc::methods::METHOD_LSP_CODE_ACTIONS;

/// One call, under a ceiling far above the budget it was given.
async fn answered(future: impl Future<Output = Terminal>) -> Terminal {
  tokio::time::timeout(Duration::from_secs(10), future)
    .await
    .expect("the call answers")
}

/// Write `src/lib.rs` and return its canonical display, which is what a location
/// names.
fn target(root: &Path, text: &str) -> (PathBuf, String) {
  let file = root.join("src").join("lib.rs");
  std::fs::write(&file, text).expect("write the target");
  let canonical = std::fs::canonicalize(&file).expect("canonical target");
  let display = path::display(&canonical);
  (canonical, display)
}

#[tokio::test]
async fn one_bare_selector_means_items_or_lines_by_profile() {
  let (root, services, registry, peer) = served("lsp-selector-definition");
  let text = "fn main() {}\n";
  let (canonical, _document) = document(&root, text);
  let (target, _target_display) = target(&root, "first\nsecond line\n");
  let target_uri = file_uri(&target).expect("target uri");
  let (sync, opened) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    sync.send(()).expect("the test is waiting");
    let locations = json!([
        {
            "uri": target_uri.clone(),
            "range": {
                "start": { "line": 0, "character": 0 },
                "end": { "line": 0, "character": 5 },
            },
        },
        {
            "uri": target_uri,
            "range": {
                "start": { "line": 1, "character": 2 },
                "end": { "line": 1, "character": 7 },
            },
        },
    ]);
    let item = peer.answer_request("textDocument/definition", locations.clone());
    let logical = peer.answer_request("textDocument/definition", locations);
    (peer, item, logical)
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
      "column": 4,
      "selector": ["1"],
  });

  // Item dialect: `1` is the first location, and the row is the page.
  let item = answered(super::definition(
    navigation_task("n1", DEFINITION, params.clone(), 5_000),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = item else {
    panic!("an item answer is a success");
  };
  assert!(value.get("page").is_none(), "{value}");
  let item: LspLocationsResult = serde_json::from_value(value).expect("locations shape");
  assert_eq!(item.servers.len(), 1);
  assert_eq!(item.servers[0].total, 2);
  assert_eq!(item.servers[0].locations.len(), 1);
  assert_eq!(
    (
      item.servers[0].locations[0].line,
      item.servers[0].locations[0].column
    ),
    (1, 1),
    "the first location, in character coordinates"
  );

  // Logical dialect: the same `1` is the document's first line, which is the
  // header the renderer wrote — not the first location.
  let mut logical_params = params.clone();
  logical_params["selector_profile"] = json!("logical");
  let logical = answered(super::definition(
    navigation_task("n2", DEFINITION, logical_params, 5_000),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = logical else {
    panic!("a logical answer is a success");
  };
  assert!(
    value["servers"].as_array().is_some_and(Vec::is_empty),
    "the page is the only page: {value}"
  );
  let logical: LspLocationsResult = serde_json::from_value(value).expect("locations shape");
  let page = logical.page.expect("a logical answer carries its page");
  assert_eq!(page.text, "1:== rust-analyzer (2 locations)");
  assert_eq!(page.total_lines, 3);
  assert_eq!(page.first_line, 1);
  assert_eq!(page.last_line, 1);
  // The caller named exactly line 1 of a three-line document: the page is what
  // was asked for, and the continuation names the next document lines.
  assert!(page.truncated, "the document continues after line 1");
  assert_eq!(
    page.next_selector,
    Some(vec!["2-2".to_string()]),
    "an explicit range still names the next document line"
  );

  let (peer, item_request, logical_request) = driven.join().expect("peer");
  // Both calls asked the same question of the server; only the projection differs.
  for request in [item_request, logical_request] {
    assert_eq!(
      request["params"]["position"],
      json!({ "line": 0, "character": 3 })
    );
  }
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn the_logical_default_is_a_folded_window_and_raw_drops_the_numbers() {
  let (root, services, registry, peer) = served("lsp-selector-hover");
  let text = "fn main() {}\n";
  let (canonical, _document) = document(&root, text);
  // One long line: the fold is what makes a logical and a folded address differ.
  let contents = "x".repeat(500);
  let announced = contents.clone();
  let (sync, opened) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    sync.send(()).expect("the test is waiting");
    let answer = json!({ "contents": announced });
    let default = peer.answer_request("textDocument/hover", answer.clone());
    let folded_all = peer.answer_request("textDocument/hover", answer.clone());
    let folded_start = peer.answer_request("textDocument/hover", answer.clone());
    let folded_continuation = peer.answer_request("textDocument/hover", answer.clone());
    let raw = peer.answer_request("textDocument/hover", answer);
    (
      peer,
      default,
      folded_all,
      folded_start,
      folded_continuation,
      raw,
    )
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

  let hover = |id: &str, selector: Option<serde_json::Value>| {
    let mut params = json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "column": 1,
        "selector_profile": "logical",
    });
    if let Some(selector) = selector {
      params["selector"] = selector;
    }
    navigation_task(id, HOVER, params, 5_000)
  };

  // The absent selector is the folded window, not a logical one.
  let default = answered(super::hover(
    hover("h1", None),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = default else {
    panic!("a hover answer is a success");
  };
  let default: LspHoverResult = serde_json::from_value(value).expect("hover shape");
  let default = default.page.expect("a page");
  assert_eq!(default.total_lines, 2, "two logical lines, folded");
  assert_eq!(
    default.text,
    format!("1:== rust-analyzer\n2:{}", fold_line(&contents)),
    "the absent selector opens the folded window and numbers every logical line"
  );
  assert!(default.text.contains(CONTINUATION), "{}", default.text);
  assert!(default.next_selector.is_none());
  assert!(!default.truncated);

  // A folded window that names everything is the default, byte for byte.
  let folded_all = answered(super::hover(
    hover("h2", Some(json!(["folded:1-2000"]))),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = folded_all else {
    panic!("a folded answer is a success");
  };
  let folded_all: LspHoverResult = serde_json::from_value(value).expect("hover shape");
  assert_eq!(folded_all.page.expect("a page"), default);

  // A folded address can start inside a logical line, and continue in it.
  let folded_start = answered(super::hover(
    hover("h3", Some(json!(["folded:2-2"]))),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = folded_start else {
    panic!("a folded answer is a success");
  };
  let folded_start: LspHoverResult = serde_json::from_value(value).expect("hover shape");
  let folded_start = folded_start.page.expect("a page");
  assert_eq!(
    folded_start.text,
    format!(
      "2:{}",
      fold_line(&contents)
        .lines()
        .next()
        .expect("the first segment")
    ),
    "the first folded segment of the contents line, numbered by its logical line"
  );
  assert_eq!(folded_start.first_line, 2);
  assert_eq!(folded_start.last_line, 2);

  let folded_continuation = answered(super::hover(
    hover("h4", Some(json!(["folded:4-4"]))),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = folded_continuation else {
    panic!("a folded answer is a success");
  };
  let folded_continuation: LspHoverResult = serde_json::from_value(value).expect("hover shape");
  let folded_continuation = folded_continuation.page.expect("a page");
  assert_eq!(
    folded_continuation.text,
    fold_line(&contents)
      .lines()
      .nth(2)
      .expect("a third folded segment")
      .to_string(),
    "a page that begins inside a line starts with the marker"
  );
  assert!(folded_continuation.text.starts_with(CONTINUATION));

  // `raw` keeps the fold but drops the line numbers, which is the one thing an
  // item selector can never do.
  let raw = answered(super::hover(
    hover("h5", Some(json!(["raw"]))),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = raw else {
    panic!("a raw answer is a success");
  };
  let raw: LspHoverResult = serde_json::from_value(value).expect("hover shape");
  let raw = raw.page.expect("a page");
  assert_eq!(
    raw.text,
    format!("== rust-analyzer\n{}", fold_line(&contents)),
    "raw keeps the document and the fold, and drops the `N:` numbers"
  );
  assert_eq!(raw.total_lines, 2);

  let (
    peer,
    default_request,
    folded_all_request,
    folded_start_request,
    folded_continuation_request,
    raw_request,
  ) = driven.join().expect("peer");
  for request in [
    default_request,
    folded_all_request,
    folded_start_request,
    folded_continuation_request,
    raw_request,
  ] {
    assert_eq!(
      request["params"]["position"],
      json!({ "line": 0, "character": 0 })
    );
  }
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn diagnostics_read_as_items_or_as_lines_by_profile() {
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
    peer.publish(&uri, Some(version), published.clone());
    // A second versionless read queues the next version for the same document.
    let change = peer.expect("textDocument/didChange");
    let version = change["params"]["textDocument"]["version"]
      .as_u64()
      .expect("a version");
    peer.expect("textDocument/didSave");
    peer.publish(&uri, Some(version), published);
    peer
  });
  let params = json!({
      "workspace": "proj",
      "path": "src/main.rs",
      "selector": ["1"],
      "wait_ms": 5_000,
  });
  let item = answered(super::diagnostics(
    diagnostics_task("d1", params.clone(), 5_000, StopSignal::new()),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = item else {
    panic!("a publish is a success");
  };
  assert!(value.get("page").is_none(), "{value}");
  let item: LspDiagnosticsResult = serde_json::from_value(value).expect("diagnostics shape");
  assert_eq!(item.servers.len(), 1);
  assert_eq!(item.servers[0].total, 2);
  assert_eq!(item.servers[0].diagnostics.len(), 1);
  assert_eq!(item.servers[0].diagnostics[0]["message"], "unused variable");

  let mut logical_params = params;
  logical_params["selector_profile"] = json!("logical");
  let logical = answered(super::diagnostics(
    diagnostics_task("d2", logical_params, 5_000, StopSignal::new()),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let peer = driven.join().expect("peer");
  let Terminal::Ok(value) = logical else {
    panic!("a publish is a success");
  };
  let logical: LspDiagnosticsResult = serde_json::from_value(value).expect("diagnostics shape");
  assert!(
    logical.servers.is_empty(),
    "the page is the only page, and `version` still names the document"
  );
  let page = logical.page.expect("a page");
  assert_eq!(page.text, "1:== rust-analyzer (2 diagnostics)");
  assert_eq!(page.total_lines, 3);
  assert_eq!(logical.version, 2);
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn raw_is_an_item_refusal_and_a_logical_modifier() {
  let (root, services, registry, peer) = served("lsp-selector-raw");
  document(&root, "fn main() {}\n");
  // No server is needed to parse a selector against its capability: the refusal
  // happens before anything is paged, and the logical page renders the entry the
  // failed server left behind.
  drop(peer);
  let task = diagnostics_task(
    "d1",
    json!({ "workspace": "proj", "path": "src/main.rs", "selector": ["raw"], "wait_ms": 1 }),
    5_000,
    StopSignal::new(),
  );
  let terminal = answered(super::diagnostics(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Err(error) = terminal else {
    panic!("an item selector cannot ask for raw");
  };
  assert_eq!(error.code, ErrorCode::BadFrame);
  assert_eq!(error.reason(), Some("selector_unsupported"));
  let data = error.data.expect("structured data");
  assert_eq!(data["kind"], "raw");
  assert_eq!(data["action"], "lsp.diagnostics");

  let task = diagnostics_task(
    "d2",
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "selector": ["raw"],
        "selector_profile": "logical",
        "wait_ms": 1,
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
    panic!("the logical profile accepts raw");
  };
  let answer: LspDiagnosticsResult = serde_json::from_value(value).expect("diagnostics shape");
  let page = answer.page.expect("a page");
  // The entry is rendered as what it had to say: whether the session died or its
  // wait expired is the server's own error, and both are an `error` line.
  assert!(
    page.text.starts_with("== rust-analyzer error "),
    "{}",
    page.text
  );
  assert!(
    !page.text.starts_with("1:"),
    "raw drops the line numbers: {}",
    page.text
  );
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_logical_profile_is_refused_where_the_frozen_tool_counts_items() {
  let (root, services, registry, peer) = served("lsp-selector-refusal");
  document(&root, "fn main() {}\n");
  drop(peer);
  let task = navigation_task(
    "n1",
    REFERENCES,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "column": 1,
        "selector": ["1-5"],
        "selector_profile": "logical",
    }),
    5_000,
  );
  let terminal = answered(super::references(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Err(error) = terminal else {
    panic!("references count items and cannot read lines");
  };
  assert_eq!(error.code, ErrorCode::BadFrame);
  assert_eq!(error.reason(), Some("selector_unsupported"));
  let data = error.data.expect("structured data");
  assert_eq!(data["kind"], "selector_profile");
  assert_eq!(data["field"], "selector_profile");
  assert_eq!(data["action"], "lsp.references");
  assert_eq!(data["accepted"], json!(["item"]));
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_code_action_listing_reads_as_lines_and_still_refuses_item_raw() {
  let (root, services, registry, peer) = served("lsp-selector-actions");
  let text = "fn main() {}\n";
  let (canonical, _document) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let (sync, opened) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    sync.send(()).expect("the test is waiting");
    let answer = json!([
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
            },
        },
        { "title": "Inline variable" },
    ]);
    // The explicit synced() setup queues its document update before either listing.
    peer.expect("textDocument/didChange");
    peer.expect("textDocument/didSave");
    let logical = peer.answer_request("textDocument/codeAction", answer);
    (peer, logical)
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

  let logical = answered(super::code_actions(
    navigation_task(
      "a1",
      CODE_ACTIONS,
      json!({
          "workspace": "proj",
          "path": "src/main.rs",
          "line": 1,
          "column": 4,
          "selector": ["raw"],
          "selector_profile": "logical",
      }),
      5_000,
    ),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = logical else {
    panic!("a logical listing is a success");
  };
  let logical: LspCodeActionsResult = serde_json::from_value(value).expect("actions shape");
  assert!(logical.servers.is_empty(), "the page is the listing");
  let page = logical.page.expect("a page");
  assert_eq!(
    page.text.lines().next(),
    Some("== rust-analyzer (2 actions)"),
    "{}",
    page.text
  );
  assert!(
    page
      .text
      .contains("1. Import `std::fmt` [quickfix] edit command=rust-analyzer.applySourceChange"),
    "{}",
    page.text
  );
  assert!(page.text.contains("2. Inline variable"), "{}", page.text);

  let item = answered(super::code_actions(
    navigation_task(
      "a2",
      CODE_ACTIONS,
      json!({
          "workspace": "proj",
          "path": "src/main.rs",
          "line": 1,
          "column": 4,
          "selector": ["raw"],
      }),
      5_000,
    ),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Err(error) = item else {
    panic!("an item listing cannot ask for raw");
  };
  assert_eq!(error.reason(), Some("selector_unsupported"));
  assert_eq!(error.data.expect("data")["action"], "lsp.code_actions");

  let (peer, logical_request) = driven.join().expect("peer");
  assert_eq!(
    logical_request["params"]["range"],
    json!({
        "start": { "line": 0, "character": 3 },
        "end": { "line": 0, "character": 7 },
    })
  );
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_logical_page_continues_where_the_default_window_stops() {
  const LINES: u32 = 2_500;
  let (root, services, registry, peer) = served("lsp-selector-continuation");
  let text = "fn main() {}\n";
  let (canonical, _document) = document(&root, text);
  let (sync, opened) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    sync.send(()).expect("the test is waiting");
    // Short lines: the folded default window (1-2000) is what ends the page,
    // not the display fold.
    let body: String = (1..=LINES).map(|n| format!("line {n}\n")).collect();
    let default = peer.answer_request("textDocument/hover", json!({ "contents": body.clone() }));
    let continued = peer.answer_request("textDocument/hover", json!({ "contents": body }));
    (peer, default, continued)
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

  let params = |selector: Option<serde_json::Value>| {
    let mut params = json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "column": 1,
        "selector_profile": "logical",
    });
    if let Some(selector) = selector {
      params["selector"] = selector;
    }
    params
  };
  let first = answered(super::hover(
    navigation_task("h1", HOVER, params(None), 5_000),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = first else {
    panic!("a hover answer is a success");
  };
  let first: LspHoverResult = serde_json::from_value(value).expect("hover shape");
  let first = first.page.expect("a page");
  assert_eq!(
    first.total_lines,
    u64::from(LINES) + 1,
    "header plus every line"
  );
  assert!(
    first.truncated,
    "the default window stops before the document does"
  );
  assert_eq!(first.last_line, 2_000, "the folded window ends here");
  let next = first.next_selector.expect("the window stopped early");

  // Reading the continuation is the same call with the page's own selector; the
  // page begins where the first one stopped and finishes the document.
  let continued = answered(super::hover(
    navigation_task("h2", HOVER, params(Some(json!(next))), 5_000),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (peer, default_request, continued_request) = driven.join().expect("peer");
  assert_eq!(
    default_request["params"]["position"],
    json!({ "line": 0, "character": 0 })
  );
  assert_eq!(
    continued_request["params"]["position"],
    json!({ "line": 0, "character": 0 })
  );
  let Terminal::Ok(value) = continued else {
    panic!("a continuation is a success");
  };
  let continued: LspHoverResult = serde_json::from_value(value).expect("hover shape");
  let continued = continued.page.expect("a page");
  assert_eq!(continued.total_lines, u64::from(LINES) + 1);
  assert_eq!(continued.first_line, 2_001);
  assert_eq!(continued.last_line, u64::from(LINES) + 1);
  assert!(continued.text.starts_with("2001:"), "{}", continued.text);
  assert!(!continued.truncated);
  assert!(continued.next_selector.is_none());
  drop(peer);
  services.stop_workspace("proj");
}

/// A rendered page is budgeted in lines, not in bytes: one logical line larger
/// than the file reader's 256 KiB page default is still one line, so the whole of
/// it is served — numbered and raw — and no tail hides behind a continuation that
/// starts after it.
#[tokio::test]
async fn a_logical_line_over_the_file_page_default_is_served_whole() {
  let (root, services, registry, peer) = served("lsp-selector-long-line");
  let text = "fn main() {}\n";
  let (canonical, _document) = document(&root, text);
  // One hover line of 300 KiB: over the file page default, and 1280 folded
  // segments inside the default 2000-line window, so the line budget is what a
  // page is cut by and it does not cut this one.
  let contents = "x".repeat(300 * 1024);
  let announced = contents.clone();
  let (sync, opened) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    sync.send(()).expect("the test is waiting");
    let answer = json!({ "contents": announced });
    let default = peer.answer_request("textDocument/hover", answer.clone());
    let raw = peer.answer_request("textDocument/hover", answer);
    (peer, default, raw)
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

  let hover = |id: &str, selector: Option<serde_json::Value>| {
    let mut params = json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "column": 1,
        "selector_profile": "logical",
    });
    if let Some(selector) = selector {
      params["selector"] = selector;
    }
    navigation_task(id, HOVER, params, 5_000)
  };

  let default = answered(super::hover(
    hover("h1", None),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = default else {
    panic!("a hover answer is a success");
  };
  let default: LspHoverResult = serde_json::from_value(value).expect("hover shape");
  let default = default.page.expect("a page");
  assert!(
    default.text.len() > 256 * 1024,
    "the page carries more than the file page default: {} bytes",
    default.text.len()
  );
  assert_eq!(
    default.text,
    format!("1:== rust-analyzer\n2:{}", fold_line(&contents)),
    "the whole line is served, folded but never clipped"
  );
  assert_eq!(default.total_lines, 2, "one header and one logical line");
  assert!(
    !default.truncated,
    "a page budgeted in lines is not cut by a byte budget"
  );
  assert!(
    default.next_selector.is_none(),
    "no part of the line is left behind"
  );

  // `raw` is the same page with the numbers dropped, and it is just as complete.
  let raw = answered(super::hover(
    hover("h2", Some(json!(["raw"]))),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (peer, default_request, raw_request) = driven.join().expect("peer");
  for request in [default_request, raw_request] {
    assert_eq!(
      request["params"]["position"],
      json!({ "line": 0, "character": 0 })
    );
  }
  let Terminal::Ok(value) = raw else {
    panic!("a raw answer is a success");
  };
  let raw: LspHoverResult = serde_json::from_value(value).expect("hover shape");
  let raw = raw.page.expect("a page");
  assert_eq!(
    raw.text,
    format!("== rust-analyzer\n{}", fold_line(&contents)),
    "raw keeps every segment of the long line"
  );
  assert!(raw.text.len() > 256 * 1024);
  assert!(!raw.truncated);
  assert!(raw.next_selector.is_none());
  drop(peer);
  services.stop_workspace("proj");
}
