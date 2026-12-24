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
  assert!(
    answer.program.is_none(),
    "a listing without program_bytes keeps the page alone"
  );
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
async fn code_action_program_lists_choices_that_an_apply_can_select() {
  let (root, services, registry, peer) = served("lsp-flat-actions-program");
  let text = "fn main() {}\n";
  let (canonical, _display) = document(&root, text);
  let uri = file_uri(&canonical).expect("file uri");
  let actions = json!([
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
      {
          "title": "Inline variable",
          "command": { "title": "Inline", "command": "inlineVariable" },
          "disabled": { "reason": "only one use" },
      },
  ]);
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    let version = expect_open(&mut peer, "fn main() {}\n");
    let first = peer.answer_request("textDocument/codeAction", actions.clone());
    let reopen = peer.expect("textDocument/didChange");
    let reopen_version = reopen["params"]["textDocument"]["version"]
      .as_u64()
      .expect("a version");
    peer.expect("textDocument/didSave");
    let second = peer.answer_request("textDocument/codeAction", actions);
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
    (
      peer,
      version,
      first,
      second,
      reopen_version,
      changed,
      changed_version,
      command,
    )
  });
  // A clipped page still leaves the complete action list on the program channel,
  // so a consumer chooses from the server's own list rather than the rendered page.
  let first_task = navigation_task(
    "a1",
    CODE_ACTIONS,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "selector": ["1"],
        "program_bytes": 4_096,
    }),
    5_000,
  );
  let first = answered(super::code_actions(
    first_task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = first else {
    panic!("a listing is an answer");
  };
  let listing: LspCodeActionsResult = serde_json::from_value(value).expect("actions shape");
  assert!(
    listing.page.text.contains("## rust-analyzer (2 actions)"),
    "{}",
    listing.page.text
  );
  assert!(listing.page.truncated, "the first page is incomplete");
  let program = listing.program.as_ref().expect("program requested");
  assert_eq!(
    program.status,
    sigil_protocol::rpc::shared::ProgramStatus::Complete
  );
  let value = program.value.as_ref().expect("complete program value");
  assert_eq!(value["workspace"], json!("proj"));
  assert_eq!(value["path"], json!(path::model(&canonical, Some(&root))));
  let choices = value["actions"].as_array().expect("action choices");
  assert_eq!(choices.len(), 2, "the whole server list is present");
  assert_eq!(choices[0]["title"], json!("Import `std::fmt`"));
  assert_eq!(choices[0]["kind"], json!("quickfix"));
  assert_eq!(choices[0]["has_edit"], json!(true));
  assert_eq!(
    choices[0]["command"],
    json!("rust-analyzer.applySourceChange")
  );
  assert_eq!(choices[1]["title"], json!("Inline variable"));
  assert_eq!(choices[1]["has_edit"], json!(false));
  assert_eq!(choices[1]["disabled"], json!("only one use"));
  let selected = choices[0]["title"].as_str().expect("choice title");

  let apply_task = navigation_task(
    "a2",
    CODE_ACTIONS,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "symbol": "main",
        "query": selected,
        "apply": true,
        "program_bytes": 4_096,
    }),
    5_000,
  );
  let second = answered(super::code_actions(
    apply_task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (
    _peer,
    version,
    first_request,
    second_request,
    reopen_version,
    changed,
    changed_version,
    command,
  ) = driven.join().expect("peer");
  assert_eq!(
    first_request["params"]["range"]["start"]["character"],
    json!(3)
  );
  assert_eq!(
    second_request["params"]["range"]["start"]["character"],
    json!(3),
    "the selected action is asked at the same position"
  );
  assert_eq!(reopen_version, version + 1);
  assert_eq!(changed, "use std::fmt;\nfn main() {}\n");
  assert_eq!(changed_version, version + 2, "the edit is the next version");
  assert_eq!(
    command["params"],
    json!({ "command": "rust-analyzer.applySourceChange" }),
    "the action's command is carried through its own object"
  );
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "use std::fmt;\nfn main() {}\n"
  );
  let Terminal::Ok(value) = second else {
    panic!("an applied action is an answer");
  };
  let applied: LspCodeActionsResult = serde_json::from_value(value).expect("actions shape");
  let receipt = applied.applied.expect("an apply reports what it did");
  assert!(receipt.applied);
  assert_eq!(receipt.title, "Import `std::fmt`");
  let program = applied.program.as_ref().expect("apply program data");
  let value = program.value.as_ref().expect("complete program value");
  assert_eq!(value["applied"]["title"], json!("Import `std::fmt`"));
  assert_eq!(value["applied"]["applied"], json!(true));
  assert_eq!(value["actions"].as_array().map(Vec::len), Some(2));
  drop(_peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn an_over_budget_code_action_program_is_limit_not_partial_choices() {
  let (root, services, registry, peer) = served("lsp-flat-actions-program-limit");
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
        "program_bytes": 8,
    }),
    5_000,
  );
  let terminal = answered(super::code_actions(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let Terminal::Ok(value) = terminal else {
    panic!("an over-budget program request keeps the page");
  };
  let listing: LspCodeActionsResult = serde_json::from_value(value).expect("actions shape");
  assert!(
    listing.page.text.contains("## rust-analyzer (2 actions)"),
    "the rendered page still names both actions: {}",
    listing.page.text
  );
  let program = listing.program.as_ref().expect("program requested");
  assert_eq!(
    program.status,
    sigil_protocol::rpc::shared::ProgramStatus::Limit
  );
  assert!(
    program.value.is_none(),
    "incomplete choices are not returned as a partial action list"
  );
  assert_eq!(program.reason.as_deref(), Some("program_bytes"));
  assert_eq!(
    std::fs::read_to_string(&canonical).expect("the file"),
    "fn main() {}\n"
  );
  drop(driven.join().expect("peer"));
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
