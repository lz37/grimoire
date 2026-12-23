//! Symbols and navigation facts: document and workspace symbol projection,
//! implementation/definition methods, occurrence addressing, and the selected
//! rows a `facts` request carries.

use sigil_protocol::rpc::lsp::LspSymbolsResult;

use super::*;

const SYMBOLS: &str = sigil_protocol::rpc::methods::METHOD_LSP_SYMBOLS;
const IMPLEMENTATION: &str = sigil_protocol::rpc::methods::METHOD_LSP_IMPLEMENTATION;
const TYPE_DEFINITION: &str = sigil_protocol::rpc::methods::METHOD_LSP_TYPE_DEFINITION;
const DEFINITION: &str = sigil_protocol::rpc::methods::METHOD_LSP_DEFINITION;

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
        "program_bytes": 4_096,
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
  let program = document.program.as_ref().expect("program requested");
  assert_eq!(
    program.status,
    sigil_protocol::rpc::shared::ProgramStatus::Complete
  );
  let value = program.value.as_ref().expect("complete program value");
  assert_eq!(
    value["servers"][0]["symbols"].as_array().map(Vec::len),
    Some(2)
  );
  assert_eq!(
    value["servers"][0]["symbols"][1]["container"],
    json!("main")
  );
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
  let call = |id: &str, selector: &str, program_bytes: Option<u64>| {
    let mut params = json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "selector": [selector],
        "facts": true,
    });
    if let Some(program_bytes) = program_bytes {
      params["program_bytes"] = json!(program_bytes);
    }
    navigation_task(id, SYMBOLS, params, 5_000)
  };
  let heading = answered(super::symbols(
    call("f1", "1-1", None),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let folded = answered(super::symbols(
    call("f2", "folded:1-1", None),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let folded_error = answered(super::symbols(
    call("f3", "folded:3-3", None),
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let single = answered(super::symbols(
    call("f4", "4102-4102", Some(1)),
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
  let program = single.program.as_ref().expect("program requested");
  assert_eq!(
    program.status,
    sigil_protocol::rpc::shared::ProgramStatus::Limit,
    "a huge inherited parent fan-out exceeds program_bytes: 1 without partial rows"
  );
  assert!(program.value.is_none());
  assert_eq!(program.reason.as_deref(), Some("program_bytes"));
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
async fn symbols_program_keeps_every_row_before_page_selection() {
  let (root, services, registry, peer) = served("lsp-symbol-program-unpaged");
  let text = "fn main() {}\n";
  document(&root, text);
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    let request = peer.answer_request(
      "textDocument/documentSymbol",
      json!([
          {
              "name": "main",
              "kind": 12,
              "selectionRange": {
                  "start": { "line": 0, "character": 3 },
                  "end": { "line": 0, "character": 7 },
              },
              "children": [{
                  "name": "x",
                  "kind": 13,
                  "selectionRange": {
                      "start": { "line": 0, "character": 0 },
                      "end": { "line": 0, "character": 1 },
                  },
              }],
          },
      ]),
    );
    (peer, request)
  });
  let task = navigation_task(
    "s1",
    SYMBOLS,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "selector": ["1-1"],
        "program_bytes": 4_096,
    }),
    5_000,
  );
  let terminal = answered(super::symbols(
    task,
    Arc::clone(&registry),
    Arc::clone(&services),
  ))
  .await;
  let (peer, _request) = driven.join().expect("peer");
  drop(peer);
  let Terminal::Ok(value) = terminal else {
    panic!("a document symbol answer is a successful call");
  };
  let answer: LspSymbolsResult = serde_json::from_value(value).expect("symbols shape");
  assert_eq!(answer.page.text, "1:## rust-analyzer (2 symbols)");
  assert!(
    answer.servers.is_none(),
    "program data does not leak selected facts"
  );
  let program = answer.program.as_ref().expect("program requested");
  assert_eq!(
    program.status,
    sigil_protocol::rpc::shared::ProgramStatus::Complete
  );
  let value = program.value.as_ref().expect("complete program value");
  assert_eq!(
    value["servers"][0]["symbols"].as_array().map(Vec::len),
    Some(2),
    "program rows are not limited by the selected page"
  );
  assert_eq!(
    value["servers"][0]["symbols"][1]["container"],
    json!("main")
  );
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
