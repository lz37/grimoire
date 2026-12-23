//! Code action listings, applying an action's edit and command, and the
//! refusals for an unmatched or disabled action.

use sigil_protocol::rpc::lsp::{LspCodeActionsResult, LspTextEdit};

use super::*;

const CODE_ACTIONS: &str = sigil_protocol::rpc::methods::METHOD_LSP_CODE_ACTIONS;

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
