use super::*;

#[tokio::test]
async fn a_character_position_crosses_as_utf16_and_the_answer_comes_back_as_characters() {
  let (root, services, registry, peer) = served("lsp-navigation-definition");
  let root = std::fs::canonicalize(&root).expect("canonical root");
  // The queried character sits after an emoji, so counting characters and
  // counting UTF-16 units disagree about the column.
  let document = root.join("src").join("main.rs");
  let text = "// 😀漢\nfn main() {}\n";
  std::fs::write(&document, text).expect("write the document");
  // The answer points into a second file with the same shape: UTF-16 unit 5 is
  // the `x` after the emoji, whose 1-based character column is 5 — no
  // conversion would have said 6.
  let target = root.join("src").join("lib.rs");
  std::fs::write(&target, "// 😀x\n").expect("write the target");
  let target_uri = file_uri(&target).expect("target uri");

  let (sync, opened) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "// 😀漢\nfn main() {}\n");
    sync.send(()).expect("the test is still waiting");
    let request = peer.answer_request(
      "textDocument/definition",
      json!([{
          "uri": target_uri,
          "range": {
              "start": { "line": 0, "character": 5 },
              "end": { "line": 0, "character": 6 },
          },
      }]),
    );
    (peer, request)
  });

  // Queue the document the way a write does: only a server holding it may be
  // asked a navigation question.
  services.synced(
    "proj",
    &root,
    &[config()],
    &environment(),
    &document,
    text,
    &crate::fs::mutate::exclusive(),
  );
  wait_opened(&opened);

  let task = navigation_task(
    "n1",
    sigil_protocol::rpc::methods::METHOD_LSP_DEFINITION,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "column": 5,
        "selector": ["raw"],
        "program_bytes": 4_096,
    }),
    5_000,
  );
  let terminal = tokio::time::timeout(
    Duration::from_secs(5),
    super::definition(task, Arc::clone(&registry), Arc::clone(&services)),
  )
  .await
  .expect("the call answers");
  let (peer, request) = driven.join().expect("peer");
  // Column 5 of `// 😀漢` is the `漢`: four characters before it, five UTF-16
  // units (the emoji is two).
  assert_eq!(
    request["params"]["position"],
    json!({ "line": 0, "character": 5 })
  );
  let Terminal::Ok(result) = terminal else {
    panic!("a server that answered is a successful call");
  };
  let answer: sigil_protocol::rpc::lsp::LspLocationsResult =
    serde_json::from_value(result).expect("locations shape");
  assert_eq!(answer.workspace, "proj");
  // A call through a workspace answers in the spelling that workspace accepts
  // back, so the document and the hit it named carry no absolute root prefix.
  let document_model = path::model(&document, Some(&root));
  let target_model = path::model(&target, Some(&root));
  assert_eq!(answer.path, document_model);
  assert_eq!(
    document_model,
    format!("src{}main.rs", std::path::MAIN_SEPARATOR)
  );
  assert_eq!(
    target_model,
    format!("src{}lib.rs", std::path::MAIN_SEPARATOR)
  );
  let program = answer.program.as_ref().expect("program requested");
  assert_eq!(
    program.status,
    sigil_protocol::rpc::shared::ProgramStatus::Complete
  );
  let value = program.value.as_ref().expect("complete program value");
  assert_eq!(value["servers"][0]["server"], json!("rust-analyzer"));
  assert_eq!(
    value["servers"][0]["locations"][0],
    json!({ "path": target_model, "line": 1, "column": 5 })
  );
  // The target's own line and character survive the projection: the answer
  // names a place a `read` call takes, not a UTF-16 offset.
  assert_eq!(
    answer.page.text,
    format!(
      "## rust-analyzer (1 location)\n\
       \n\
       | Path | Line | Column |\n\
       | --- | --- | --- |\n\
       | {} | 1 | 5 |",
      target_model
    )
  );
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn references_carry_the_declaration_flag_and_an_empty_answer_is_not_an_error() {
  let (root, services, registry, peer) = served("lsp-navigation-references");
  let root = std::fs::canonicalize(&root).expect("canonical root");
  let document = root.join("src").join("main.rs");
  let text = "// 😀漢\nfn main() {}\n";
  std::fs::write(&document, text).expect("write the document");
  let (sync, opened) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "// 😀漢\nfn main() {}\n");
    sync.send(()).expect("the test is still waiting");
    let request = peer.answer_request("textDocument/references", json!([]));
    (peer, request)
  });
  services.synced(
    "proj",
    &root,
    &[config()],
    &environment(),
    &document,
    text,
    &crate::fs::mutate::exclusive(),
  );
  wait_opened(&opened);
  let task = navigation_task(
    "n1",
    sigil_protocol::rpc::methods::METHOD_LSP_REFERENCES,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 2,
        "column": 1,
        "include_declaration": false,
        "selector": ["raw"],
    }),
    5_000,
  );
  let terminal = tokio::time::timeout(
    Duration::from_secs(5),
    super::references(task, Arc::clone(&registry), Arc::clone(&services)),
  )
  .await
  .expect("the call answers");
  let (peer, request) = driven.join().expect("peer");
  assert_eq!(
    request["params"]["context"],
    json!({ "includeDeclaration": false })
  );
  let Terminal::Ok(result) = terminal else {
    panic!("an empty reference list is a successful answer");
  };
  let answer: sigil_protocol::rpc::lsp::LspLocationsResult =
    serde_json::from_value(result).expect("locations shape");
  // An empty answer is the server's section with an empty table: the caller
  // sees which server said nothing, and nothing here is an error.
  assert_eq!(
    answer.page.text,
    "## rust-analyzer (0 locations)\n\n| Path | Line | Column |\n| --- | --- | --- |"
  );
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn hover_flattens_markup_and_projects_its_range() {
  let (root, services, registry, peer) = served("lsp-navigation-hover");
  let root = std::fs::canonicalize(&root).expect("canonical root");
  let document = root.join("src").join("main.rs");
  let text = "fn main() {}\n";
  std::fs::write(&document, text).expect("write the document");
  let (sync, opened) = std::sync::mpsc::channel();
  let driven = std::thread::spawn(move || {
    let mut peer = peer;
    peer.expect_initialize();
    peer.expect("initialized");
    expect_open(&mut peer, "fn main() {}\n");
    sync.send(()).expect("the test is still waiting");
    let request = peer.answer_request(
      "textDocument/hover",
      json!({
          "contents": { "kind": "markdown", "value": "fn main() -> ()" },
          "range": {
              "start": { "line": 0, "character": 3 },
              "end": { "line": 0, "character": 7 },
          },
      }),
    );
    (peer, request)
  });
  services.synced(
    "proj",
    &root,
    &[config()],
    &environment(),
    &document,
    text,
    &crate::fs::mutate::exclusive(),
  );
  wait_opened(&opened);
  let task = navigation_task(
    "n1",
    sigil_protocol::rpc::methods::METHOD_LSP_HOVER,
    json!({
        "workspace": "proj",
        "path": "src/main.rs",
        "line": 1,
        "column": 4,
        "selector": ["raw"],
    }),
    5_000,
  );
  let terminal = tokio::time::timeout(
    Duration::from_secs(5),
    super::hover(task, Arc::clone(&registry), Arc::clone(&services)),
  )
  .await
  .expect("the call answers");
  let (peer, _request) = driven.join().expect("peer");
  let Terminal::Ok(result) = terminal else {
    panic!("a hover answer is a successful call");
  };
  let answer: sigil_protocol::rpc::lsp::LspHoverResult =
    serde_json::from_value(result).expect("hover shape");
  // The markup's own text is relayed line for line, and the span the server
  // attributed it to is stated in the document's own 1-based characters. The
  // document is named the way the workspace call takes it back.
  let model = path::model(&document, Some(&root));
  assert_eq!(answer.path, model);
  assert_eq!(model, format!("src{}main.rs", std::path::MAIN_SEPARATOR));
  assert_eq!(
    answer.page.text,
    format!("## rust-analyzer\n\nfn main() -> ()\n\nrange: `{model}`:1:4-1:8")
  );
  drop(peer);
  services.stop_workspace("proj");
}

#[tokio::test]
async fn a_document_no_server_holds_answers_an_empty_fan_out() {
  // No server was ever started for this workspace: a configured entry exists,
  // so the query is a valid one, and nothing is tracking the document.
  let (root, _file) = project("lsp-navigation-untracked");
  std::fs::write(
    root.join(".lsp.json"),
    json!({ "servers": { SERVER: {
            "command": "/nonexistent/rust-analyzer",
            "fileTypes": [".rs"],
        } } })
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
  let registry = Arc::new(registry);
  let services = Arc::new(LspRuntime::new());
  let task = navigation_task(
    "n1",
    sigil_protocol::rpc::methods::METHOD_LSP_DEFINITION,
    json!({ "workspace": "proj", "path": "src/main.rs", "line": 1, "column": 1 }),
    5_000,
  );
  let terminal = tokio::time::timeout(
    Duration::from_secs(5),
    super::definition(task, Arc::clone(&registry), Arc::clone(&services)),
  )
  .await
  .expect("the call answers");
  let Terminal::Ok(result) = terminal else {
    panic!("no tracking server is an empty answer, not a failure");
  };
  let answer: sigil_protocol::rpc::lsp::LspLocationsResult =
    serde_json::from_value(result).expect("locations shape");
  // No server answered, so the document has no sections at all: it is empty
  // rather than a heading for a server nothing was asked of.
  assert!(answer.page.text.is_empty());
  assert_eq!(answer.page.total_lines, 0);
  assert_eq!(
    services.service_status("proj", SERVER),
    WorkspaceStatus::Stopped,
    "a navigation never starts a server"
  );
}
