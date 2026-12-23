//! One reading dialect for the LSP family: the rendered Markdown document.
//!
//! Every assertion is a consumer's. An absent selector is the folded window, a
//! logical range names document lines, `folded:` ranges may start inside one,
//! `raw` drops the numbers, and the continuation names the lines the page left
//! unread — for every one of these actions, because they all answer the same
//! envelope.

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

/// Write `src/lib.rs` and return its canonical path and the path a location
/// names: relative to the workspace root, because that is the spelling the same
/// workspace call takes back.
fn target(root: &Path, text: &str) -> (PathBuf, String) {
  let file = root.join("src").join("lib.rs");
  std::fs::write(&file, text).expect("write the target");
  let canonical = std::fs::canonicalize(&file).expect("canonical target");
  let model = path::model(&canonical, Some(root));
  (canonical, model)
}

#[tokio::test]
async fn a_range_names_document_lines_and_the_header_is_line_one() {
  let (root, services, registry, peer) = served("lsp-selector-definition");
  let text = "fn main() {}\n";
  let (canonical, _document) = document(&root, text);
  let (target, target_model) = target(&root, "first\nsecond line\n");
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
    let first = peer.answer_request("textDocument/definition", locations.clone());
    let whole = peer.answer_request("textDocument/definition", locations);
    (peer, first, whole)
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
  let params = |selector: serde_json::Value| {
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "column": 4,
        "selector": selector,
    })
  };

  // `1` is the document's first line — the server heading — not the first
  // location, because the answer has one reading coordinate now.
  let first = answered(super::definition(
    navigation_task("n1", DEFINITION, params(json!(["1"])), 5_000),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = first else {
    panic!("a definition answer is a success");
  };
  let first: LspLocationsResult = serde_json::from_value(value).expect("locations shape");
  assert_eq!(
    first.page.text, "1:## rust-analyzer (2 locations)",
    "the heading is the document's first line"
  );
  assert_eq!(first.page.total_lines, 6);
  assert_eq!(first.page.first_line, 1);
  assert_eq!(first.page.last_line, 1);
  assert!(first.page.truncated, "the document continues after line 1");
  assert_eq!(
    first.page.next_selector,
    Some(vec!["2-2".to_string()]),
    "the continuation names the next document line"
  );

  // The whole document, unnumbered: one table per server, every location it
  // named, in its own order.
  let whole = answered(super::definition(
    navigation_task("n2", DEFINITION, params(json!(["raw"])), 5_000),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = whole else {
    panic!("a raw answer is a success");
  };
  let whole: LspLocationsResult = serde_json::from_value(value).expect("locations shape");
  assert_eq!(
    whole.page.text,
    format!(
      "## rust-analyzer (2 locations)\n\n\
       | Path | Line | Column |\n\
       | --- | --- | --- |\n\
       | {target_model} | 1 | 1 |\n\
       | {target_model} | 2 | 3 |"
    )
  );
  assert!(!whole.page.truncated);
  assert!(whole.page.next_selector.is_none());

  let (peer, first_request, whole_request) = driven.join().expect("peer");
  // Both calls asked the same question of the server; only the page differs.
  for request in [first_request, whole_request] {
    assert_eq!(
      request["params"]["position"],
      json!({ "line": 0, "character": 3 })
    );
  }
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn the_default_is_a_folded_window_and_raw_drops_the_numbers() {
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
    });
    if let Some(selector) = selector {
      params["selector"] = selector;
    }
    navigation_task(id, HOVER, params, 5_000)
  };

  // The absent selector is the folded window, which is every folded line here.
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
  assert_eq!(default.page.total_lines, 3, "heading, blank line, contents");
  assert_eq!(
    default.page.text,
    format!("1:## rust-analyzer\n2:\n3:{}", fold_line(&contents)),
    "the absent selector opens the folded window and numbers every logical line"
  );
  assert!(
    default.page.text.contains(CONTINUATION),
    "{}",
    default.page.text
  );
  assert!(default.page.next_selector.is_none());
  assert!(!default.page.truncated);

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
  assert_eq!(folded_all.page, default.page);

  // A folded address can start inside a logical line, and continue in it.
  let folded_start = answered(super::hover(
    hover("h3", Some(json!(["folded:3-3"]))),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = folded_start else {
    panic!("a folded answer is a success");
  };
  let folded_start: LspHoverResult = serde_json::from_value(value).expect("hover shape");
  assert_eq!(
    folded_start.page.text,
    format!(
      "3:{}",
      fold_line(&contents)
        .lines()
        .next()
        .expect("the first segment")
    ),
    "the first folded segment of the contents line, numbered by its logical line"
  );
  assert_eq!(folded_start.page.first_line, 3);
  assert_eq!(folded_start.page.last_line, 3);

  let folded_continuation = answered(super::hover(
    hover("h4", Some(json!(["folded:5-5"]))),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = folded_continuation else {
    panic!("a folded answer is a success");
  };
  let folded_continuation: LspHoverResult = serde_json::from_value(value).expect("hover shape");
  assert_eq!(
    folded_continuation.page.text,
    fold_line(&contents)
      .lines()
      .nth(2)
      .expect("a third folded segment")
      .to_string(),
    "a page that begins inside a line starts with the marker"
  );
  assert!(folded_continuation.page.text.starts_with(CONTINUATION));

  // `raw` keeps the fold but drops the line numbers.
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
  assert_eq!(
    raw.page.text,
    format!("## rust-analyzer\n\n{}", fold_line(&contents)),
    "raw keeps the document and the fold, and drops the `N:` numbers"
  );
  assert_eq!(raw.page.total_lines, 3);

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
  services.stop_workspace("proj");
}

#[tokio::test]
async fn references_read_document_lines_too() {
  let (root, services, registry, peer) = served("lsp-selector-references");
  let text = "fn main() {}\n";
  let (canonical, _document) = document(&root, text);
  let (target, target_model) = target(&root, "first\nsecond line\n");
  let target_uri = file_uri(&target).expect("target uri");
  let (sync, opened) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    sync.send(()).expect("the test is waiting");
    let answer = peer.answer_request(
      "textDocument/references",
      json!([{
          "uri": target_uri,
          "range": {
              "start": { "line": 0, "character": 0 },
              "end": { "line": 0, "character": 5 },
          },
      }]),
    );
    (peer, answer)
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
  let terminal = answered(super::references(
    navigation_task(
      "n1",
      REFERENCES,
      json!({
          "workspace": "proj",
          "path": "src/main.rs",
          "line": 1,
          "column": 1,
          "selector": ["3-"],
      }),
      5_000,
    ),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (peer, request) = driven.join().expect("peer");
  let Terminal::Ok(value) = terminal else {
    panic!("a references answer is a success");
  };
  let answer: LspLocationsResult = serde_json::from_value(value).expect("locations shape");
  assert_eq!(
    answer.page.text,
    format!(
      "3:| Path | Line | Column |\n\
       4:| --- | --- | --- |\n\
       5:| {target_model} | 1 | 1 |"
    ),
    "references answer the same document as definitions"
  );
  assert_eq!(answer.page.first_line, 3);
  assert_eq!(answer.page.total_lines, 5);
  assert_eq!(
    request["params"]["context"],
    json!({ "includeDeclaration": true }),
    "the reference request keeps its own parameters"
  );
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_code_action_listing_indexes_the_servers_own_list() {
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
    // The explicit synced() setup queues its document update before the listing.
    peer.expect("textDocument/didChange");
    peer.expect("textDocument/didSave");
    let listing = peer.answer_request("textDocument/codeAction", answer);
    (peer, listing)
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

  let terminal = answered(super::code_actions(
    navigation_task(
      "a1",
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
  let Terminal::Ok(value) = terminal else {
    panic!("a listing is a success");
  };
  let listing: LspCodeActionsResult = serde_json::from_value(value).expect("actions shape");
  assert!(listing.applied.is_none(), "a listing is not an apply");
  assert_eq!(
    listing.page.text.lines().next(),
    Some("## rust-analyzer (2 actions)"),
    "{}",
    listing.page.text
  );
  assert!(
    listing.page.text.contains(
      "| 1 | Import &#96;std::fmt&#96; | quickfix |  | edit | rust-analyzer.applySourceChange |"
    ),
    "{}",
    listing.page.text
  );
  assert!(
    listing.page.text.contains("| 2 | Inline variable |"),
    "{}",
    listing.page.text
  );

  let (peer, request) = driven.join().expect("peer");
  assert_eq!(
    request["params"]["range"],
    json!({
        "start": { "line": 0, "character": 3 },
        "end": { "line": 0, "character": 7 },
    })
  );
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_page_continues_where_the_default_window_stops() {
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
  assert_eq!(
    first.page.total_lines,
    u64::from(LINES) + 2,
    "heading, blank line, and every contents line"
  );
  assert!(
    first.page.truncated,
    "the default window stops before the document does"
  );
  assert_eq!(first.page.last_line, 2_000, "the folded window ends here");
  let next = first.page.next_selector.expect("the window stopped early");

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
  assert_eq!(continued.page.total_lines, u64::from(LINES) + 2);
  assert_eq!(continued.page.first_line, 2_001);
  assert_eq!(continued.page.last_line, u64::from(LINES) + 2);
  assert!(
    continued.page.text.starts_with("2001:"),
    "{}",
    continued.page.text
  );
  assert!(!continued.page.truncated);
  assert!(continued.page.next_selector.is_none());
  drop(peer);
  services.stop_workspace("proj");
}

/// A rendered page is budgeted in lines, not in bytes: one logical line larger
/// than the file reader's 256 KiB page default is still one line, so the whole of
/// it is served — numbered and raw — and no tail hides behind a continuation that
/// starts after it.
#[tokio::test]
async fn a_line_over_the_file_page_default_is_served_whole() {
  let (root, services, registry, peer) = served("lsp-selector-long-line");
  let text = "fn main() {}\n";
  let (canonical, _document) = document(&root, text);
  // One hover line of 300 KiB: over the file page default, and far inside the
  // default 2000-line window, so the line budget is what a page is cut by and it
  // does not cut this one.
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
  assert!(
    default.page.text.len() > 256 * 1024,
    "the page carries more than the file page default: {} bytes",
    default.page.text.len()
  );
  assert_eq!(
    default.page.text,
    format!("1:## rust-analyzer\n2:\n3:{}", fold_line(&contents)),
    "the whole line is served, folded but never clipped"
  );
  assert_eq!(
    default.page.total_lines, 3,
    "a heading, a blank line and one contents line"
  );
  assert!(
    !default.page.truncated,
    "a page budgeted in lines is not cut by a byte budget"
  );
  assert!(
    default.page.next_selector.is_none(),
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
  assert_eq!(
    raw.page.text,
    format!("## rust-analyzer\n\n{}", fold_line(&contents)),
    "raw keeps every segment of the long line"
  );
  assert!(raw.page.text.len() > 256 * 1024);
  assert!(!raw.page.truncated);
  assert!(raw.page.next_selector.is_none());
  drop(peer);
  services.stop_workspace("proj");
}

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
