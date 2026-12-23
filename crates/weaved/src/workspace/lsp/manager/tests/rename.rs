//! Renames and file moves as a consumer sees them: preview, apply, the text
//! and file edits queued for each server, and every server being asked.

use sigil_protocol::rpc::lsp::{LspRenameFileResult, LspRenameResult, LspTextEdit};

use super::*;

const RENAME: &str = sigil_protocol::rpc::methods::METHOD_LSP_RENAME;
const RENAME_FILE: &str = sigil_protocol::rpc::methods::METHOD_LSP_RENAME_FILE;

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
